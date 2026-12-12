import { Injectable } from "@nestjs/common";
import { and, asc, desc, eq, isNull, max } from "drizzle-orm";
import type { z } from "zod";
import { AuditService } from "@/core/db/audit";
import { newId } from "@/core/db/ids";
import { OutboxService } from "@/core/db/outbox";
import { TxService } from "@/core/db/tx";
import type { SessionUser } from "@/core/http/context";
import { AppError } from "@/core/http/errors";
import { MAX_UPLOAD_BYTES, PART_BYTES, StorageService } from "@/core/storage/storage.service";
import { files, ifrsRules, ifrsRuleUploads } from "@/db/schema";
import { entityOf, tid } from "@/modules/leases/common";
import { approveProblem, inForce, upcoming } from "./rulebook.logic";
import type { RuleCompleteDto, RuleDraftDto, RulePatchDto, RuleUploadDto, RuleUploadOut } from "./rulebook.dto";

const PURPOSE = "ifrs-rulebook";
const SME_FRAMEWORK = "IFRS for SMEs";
const TYPES = /\.(pdf|docx)$/i;
const invalid = (m: string) => new AppError(422, "rule_invalid", m);
const notFound = (m = "Not found.") => new AppError(404, "not_found", m);
const today = () => new Date().toISOString().slice(0, 10);
type Rule = typeof ifrsRules.$inferSelect;
type Upload = typeof ifrsRuleUploads.$inferSelect;

const ser = (r: Rule) => ({
  id: r.id, key: r.key, version: r.version, framework: r.framework, ref: r.ref, title: r.title, summary: r.summary, params: (r.params ?? {}) as Record<string, unknown>,
  applies: r.applies, change: r.change, effectiveFrom: r.effectiveFrom, status: r.status, source: r.source, uploadId: r.uploadId, quote: r.quote, page: r.page,
  createdAt: r.createdAt.toISOString(), approvedAt: r.approvedAt?.toISOString() ?? null,
});
const serUpload = (u: Upload) => ({ id: u.id, fileName: u.fileName, status: u.status, message: u.message, proposals: u.proposals, model: u.model, cost: u.cost, createdAt: u.createdAt.toISOString() });

/**
 * The IFRS rulebook. Komputy staff keep it (platform/rulebook): upload an amendment and the leases worker proposes
 * draft versions, or write one by hand; an admin approves each with its effective date. Workspaces read the provisions
 * in force (leases/rulebook), and the engine and checks read the same table (workers leases/rules.py).
 */
@Injectable()
export class RulebookService {
  constructor(private readonly tx: TxService, private readonly outbox: OutboxService, private readonly audit: AuditService, private readonly storage: StorageService) {}

  /** Staff: every version, the keys in force today, and recent uploads. */
  all() {
    return this.tx.runAsSystem(async (tx) => {
      const rows = await tx.select().from(ifrsRules).orderBy(asc(ifrsRules.key), desc(ifrsRules.version));
      const ups = await tx.select().from(ifrsRuleUploads).orderBy(desc(ifrsRuleUploads.createdAt)).limit(50);
      const d = today();
      return { today: d, rules: rows.map(ser), inForce: inForce(rows, d).map((r) => r.id), uploads: ups.map(serUpload) };
    });
  }

  /** Workspaces: the provisions in force today, and approved changes still to come, for the company's framework
   *  (IFRS for SMEs Section 20, or full IFRS). */
  current(u: SessionUser) {
    return this.tx.run(async (tx) => {
      const e = await entityOf(tx, tid(u));
      const framework = e?.framework === "SMES" ? "SMES" : "IFRS16";
      const mine = (r: Rule) => (r.framework === SME_FRAMEWORK) === (framework === "SMES");
      const rows = (await tx.select().from(ifrsRules).where(eq(ifrsRules.status, "approved"))).filter(mine);
      const d = today();
      return { today: d, framework, rules: inForce(rows, d).map(ser), upcoming: upcoming(rows, d).map(ser) };
    });
  }

  draft(u: SessionUser, b: RuleDraftDto) {
    return this.tx.runAsSystem(async (tx) => {
      const [{ n }] = await tx.select({ n: max(ifrsRules.version) }).from(ifrsRules).where(eq(ifrsRules.key, b.key));
      const id = newId();
      await tx.insert(ifrsRules).values({ id, key: b.key, version: (n ?? 0) + 1, framework: b.framework, ref: b.ref, title: b.title, summary: b.summary,
        params: b.params, applies: b.applies, change: b.change, effectiveFrom: b.effectiveFrom, status: "draft", source: "Written by Komputy staff", createdBy: u.id });
      await this.audit.record(tx, { action: "rulebook.draft", entity: "ifrs_rule", entityId: id, after: { key: b.key, change: b.change }, tenantId: null });
      return { id };
    });
  }

  patch(u: SessionUser, id: string, b: RulePatchDto) {
    return this.tx.runAsSystem(async (tx) => {
      const r = await this.draftRow(tx, id);
      await tx.update(ifrsRules).set({ ...b }).where(eq(ifrsRules.id, r.id));
      await this.audit.record(tx, { action: "rulebook.edit", entity: "ifrs_rule", entityId: id, before: { title: r.title, effectiveFrom: r.effectiveFrom, params: r.params }, after: b, tenantId: null });
      return { ok: true as const };
    });
  }

  decide(u: SessionUser, id: string, approve: boolean) {
    return this.tx.runAsSystem(async (tx) => {
      const r = await this.draftRow(tx, id);
      if (approve) {
        const rows = await tx.select().from(ifrsRules).where(eq(ifrsRules.key, r.key));
        const p = approveProblem(rows, r);
        if (p) throw invalid(p);
      }
      await tx.update(ifrsRules).set(approve ? { status: "approved", approvedBy: u.id, approvedAt: new Date() } : { status: "rejected" }).where(eq(ifrsRules.id, id));
      await this.audit.record(tx, { action: approve ? "rulebook.approve" : "rulebook.reject", entity: "ifrs_rule", entityId: id,
        after: { key: r.key, version: r.version, effectiveFrom: r.effectiveFrom }, tenantId: null });
      return { ok: true as const };
    });
  }

  /** Presign the amendment upload (no workspace: the file is platform-wide). */
  upload(u: SessionUser, b: RuleUploadDto): Promise<z.infer<typeof RuleUploadOut>> {
    if (!TYPES.test(b.name)) throw invalid("Upload the amendment as a PDF or Word (.docx) file.");
    if (b.size > MAX_UPLOAD_BYTES) throw invalid(`${b.name} is larger than 20 MB.`);
    return this.tx.runAsSystem(async (tx) => {
      const id = newId(), fileId = newId();
      const key = StorageService.key(null, PURPOSE, b.name);
      const base = { id: fileId, tenantId: null, purpose: PURPOSE, key, filename: b.name, contentType: b.contentType, size: b.size, createdBy: u.id };
      await tx.insert(ifrsRuleUploads).values({ id, fileId, fileName: b.name, createdBy: u.id });
      if (b.size <= PART_BYTES) {
        const p = await this.storage.presignPut(key, b.contentType, b.size);
        await tx.insert(files).values(base);
        return { id, url: p.url };
      }
      const m = await this.storage.createMultipart(key, b.contentType, b.size);
      await tx.insert(files).values({ ...base, uploadId: m.uploadId });
      return { id, uploadId: m.uploadId, partSize: m.partSize, urls: m.urls };
    });
  }

  /** The bytes are in storage: queue the worker to read the amendment and propose drafts. */
  complete(u: SessionUser, id: string, b: RuleCompleteDto) {
    return this.tx.runAsSystem(async (tx) => {
      const [up] = await tx.select().from(ifrsRuleUploads).where(eq(ifrsRuleUploads.id, id)).for("update");
      if (!up) throw notFound("Upload not found.");
      if (up.status !== "uploading") return { ok: true as const };
      const [f] = await tx.select().from(files).where(and(eq(files.id, up.fileId), isNull(files.tenantId), eq(files.purpose, PURPOSE)));
      if (!f) throw notFound("Upload not found.");
      if (f.uploadId) await this.storage.completeMultipart(f.key, f.uploadId, b.parts ?? []);
      const h = await this.storage.head(f.key);
      if (!h || h.size !== f.size) throw invalid("The upload didn't finish. Try again.");
      await tx.update(files).set({ status: "uploaded", updatedAt: new Date() }).where(eq(files.id, f.id));
      await tx.update(ifrsRuleUploads).set({ status: "reading" }).where(eq(ifrsRuleUploads.id, id));
      await this.outbox.add(tx, { type: "leases.rulebook_extract", payload: { uploadId: id, requestedBy: u.id } });
      await this.audit.record(tx, { action: "rulebook.upload", entity: "ifrs_rule_upload", entityId: id, after: { fileName: up.fileName }, tenantId: null });
      return { ok: true as const };
    });
  }

  file(id: string) {
    return this.tx.runAsSystem(async (tx) => {
      const [up] = await tx.select().from(ifrsRuleUploads).where(eq(ifrsRuleUploads.id, id));
      const [f] = up ? await tx.select().from(files).where(eq(files.id, up.fileId)) : [];
      if (!f || f.status !== "uploaded") throw notFound("File not found.");
      return { url: await this.storage.presignGet(f.key, f.filename ?? "amendment"), fileName: f.filename ?? "amendment" };
    });
  }

  private async draftRow(tx: Parameters<Parameters<TxService["run"]>[0]>[0], id: string) {
    const [r] = await tx.select().from(ifrsRules).where(eq(ifrsRules.id, id)).for("update");
    if (!r) throw notFound("Provision not found.");
    if (r.status !== "draft") throw invalid("Only a draft can be changed. Write a new version instead.");
    return r;
  }
}
