import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Inject, Injectable } from "@nestjs/common";
import { and, asc, count, desc, eq, gte, inArray, isNotNull, ne, sum } from "drizzle-orm";
import type { z } from "zod";
import { ENV, type Env } from "@/core/config/env";
import { AppError } from "@/core/http/errors";
import { AuditService } from "@/core/db/audit";
import type { Tx } from "@/core/db/db";
import { newId } from "@/core/db/ids";
import { OutboxService } from "@/core/db/outbox";
import { tenantScoped } from "@/core/db/tenant";
import { TxService } from "@/core/db/tx";
import type { SessionUser } from "@/core/http/context";
import { RealtimeService } from "@/core/realtime/realtime.service";
import { StorageService } from "@/core/storage/storage.service";
import { files, leaseDocuments, leaseEntities, leaseImportBatches, leaseImportRows, leases, leaseVersions, tenants } from "@/db/schema";
import { audit, completeUpload, entityOf, iso, leaseInvalid, leaseNotFound, need, presignUpload, putDownload, requireSetup, tid } from "../common";
import { LeasesPyJobs } from "../py-jobs";
import { LeasesImportsService } from "../imports/leases-imports.service";
import { LeasesRegisterService } from "../register/leases-register.service";
import type { CompleteAllIn, CreateIn, MappingIn, MODELS, PatchItemIn } from "./leases-intake.dto";
import { FIELDS, PRESETS } from "./fields";
import { applyPatch, approveBlock, counts, eventOf, type Item, providers, serItem } from "./intake-logic";

type Batch = typeof leaseImportBatches.$inferSelect;
type Row = typeof leaseImportRows.$inferSelect;
type FileRef = { fileId: string; name: string; size: number; contentType: string; sha256: string };
const KINDS = ["sheet", "documents"] as const;
const SHEET = /\.(csv|xlsx|xlsm)$/i, DOC = /\.(pdf|docx?|odt|rtf|png|jpe?g|webp)$/i;
const ASSETS = __filename.endsWith(".ts") ? join(__dirname, "assets") : join(__dirname, "intake-assets");
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

/**
 * Workflow: POST (presign every file, status uploading) -> complete (processing; sheet: leases.intake_parse,
 * documents: one item + leases.intake_extract per file) -> review (PUT mapping re-parses, PATCH item re-checks via
 * leases.intake_check, approve) -> commit (committing; leases.intake_commit -> done). Python owns parsing, extraction,
 * checks and drafts; Nest owns the states. Rows live in lease_import_batches/rows with kind sheet|documents.
 * An item with action "amend" changes the lease in lease_id: confirming it records that change through the register's
 * event flow (preview, new version, calculate, submit to a reviewer), the same as a change made on the lease page.
 */
/** A change that waited for its lease and was released when the lease was approved: it can be sent after the upload is done. */
const released = (b: Batch, r: Row) => b.status === "done" && r.action === "amend" && ["ready", "needs_review"].includes(r.status ?? "");

@Injectable()
export class LeasesIntakeService {
  constructor(
    private readonly tx: TxService, private readonly outbox: OutboxService, private readonly audit: AuditService, private readonly storage: StorageService,
    private readonly rt: RealtimeService, private readonly py: LeasesPyJobs, private readonly imports: LeasesImportsService, private readonly register: LeasesRegisterService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  private changed(t: string, code: string) { return this.rt.emit({ tenantId: t }, "leases.intake", { code }).catch(() => null); }

  private async batch(tx: Tx, t: string, code: string, lock = false) {
    const q = tenantScoped(tx, leaseImportBatches, t).select(and(eq(leaseImportBatches.code, code), ne(leaseImportBatches.kind, "legacy")));
    const [b] = lock ? await q.for("update") : await q;
    if (!b) throw leaseNotFound("Intake not found.");
    return b;
  }

  private async item(tx: Tx, t: string, b: Batch, id: string, lock = false) {
    const n = Number(id);
    if (!Number.isInteger(n)) throw leaseNotFound("Item not found.");
    const q = tenantScoped(tx, leaseImportRows, t).select(and(eq(leaseImportRows.batchId, b.id), eq(leaseImportRows.id, n)));
    const [r] = lock ? await q.for("update") : await q;
    if (!r) throw leaseNotFound("Item not found.");
    return r;
  }

  /** Items with the lease each change applies to (code and name, for the review screen). */
  private async withTargets(tx: Tx, t: string, rs: Row[]) {
    const ids = [...new Set(rs.filter((r) => r.action === "amend" && r.leaseId).map((r) => r.leaseId!))];
    const ls = ids.length ? await tenantScoped(tx, leases, t).select(inArray(leases.id, ids)) : [];
    const by = new Map(ls.map((l) => [l.id, { id: l.id, code: l.code, name: l.name }]));
    return rs.map((r) => ({ ...serItem(r), ...(r.action === "amend" && { target: (r.leaseId && by.get(r.leaseId)) || null }) }));
  }

  private async ser(tx: Tx, t: string, bs: Batch[], withItems: boolean) {
    const rs = bs.length ? await tenantScoped(tx, leaseImportRows, t).select(inArray(leaseImportRows.batchId, bs.map((b) => b.id))).orderBy(asc(leaseImportRows.row)) : [];
    const items = withItems ? await this.withTargets(tx, t, rs) : [];
    return bs.map((b) => {
      const mine = rs.filter((r) => r.batchId === b.id);
      const sheets = b.sheets as unknown[];
      return {
        code: b.code, kind: b.kind as (typeof KINDS)[number], status: b.status, progress: b.progress, total: mine.length, createdAt: iso(b.createdAt) ?? "", createdBy: b.createdBy,
        fileNames: (b.files as FileRef[]).map((f) => f.name), counts: counts(mine), preset: b.preset,
        ...(b.kind === "sheet" && sheets.length && { mapping: sheets as never }),
        ...(withItems && { items: items.filter((i) => mine.some((r) => String(r.id) === i.id)) }),
      };
    });
  }

  private one(tx: Tx, t: string, b: Batch) { return this.ser(tx, t, [b], true).then((x) => x[0]); }

  list(u: SessionUser) {
    const t = tid(u);
    return this.tx.run(async (tx) => this.ser(tx, t, await tenantScoped(tx, leaseImportBatches, t).select(ne(leaseImportBatches.kind, "legacy")).orderBy(desc(leaseImportBatches.createdAt)), false));
  }

  get(u: SessionUser, code: string) {
    const t = tid(u);
    return this.tx.run(async (tx) => this.one(tx, t, await this.batch(tx, t, code)));
  }

  fields() { return FIELDS; }

  presets(u: SessionUser) {
    const t = tid(u);
    return this.tx.run(async (tx) => {
      const e = await entityOf(tx, t);
      const custom = ((e?.intakePresets as { id: string; label: string }[]) ?? []).map((p) => ({ id: p.id, label: p.label, description: "Saved mapping" }));
      return [...PRESETS, ...custom];
    });
  }

  // ─── Settings ────────────────────────────────────────────────────────────
  settings(u: SessionUser) {
    const t = tid(u);
    return this.tx.run(async (tx) => {
      const e = await entityOf(tx, t);
      const [w] = await tx.select({ off: tenants.intakeAiDisabled }).from(tenants).where(eq(tenants.id, t));
      const p = providers(this.env), m = (e?.intakeModel ?? "qwen") as (typeof MODELS)[number];
      const from = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1));
      const [s] = await tx.select({ n: count(), cost: sum(leaseImportRows.cost) }).from(leaseImportRows)
        .innerJoin(leaseImportBatches, eq(leaseImportBatches.id, leaseImportRows.batchId))
        .where(and(eq(leaseImportRows.tenantId, t), isNotNull(leaseImportRows.model), gte(leaseImportBatches.createdAt, from)));
      return {
        aiEnabled: !w?.off, model: m, fallback: e?.intakeFallback ?? false,
        configured: m === "sonnet" || m === "opus" ? p.anthropic : p.cloudflare, providers: p,
        spend: { month: from.toISOString().slice(0, 7), contracts: s?.n ?? 0, cost: Number(s?.cost ?? 0) },
      };
    });
  }


  // ─── Downloads ───────────────────────────────────────────────────────────
  template(u: SessionUser, v: string | undefined) {
    if (v === "1") return this.imports.template(u);
    const t = tid(u);
    return this.tx.run((tx) => putDownload(tx, this.storage, t, u.id, "lease-exports", "komputy_leases_template_v2.xlsx", readFileSync(join(ASSETS, "komputy_leases_template_v2.xlsx")), XLSX));
  }

  summaryForm(u: SessionUser) {
    const t = tid(u);
    return this.tx.run((tx) => putDownload(tx, this.storage, t, u.id, "lease-exports", "komputy_lease_summary_form.pdf", readFileSync(join(ASSETS, "komputy_lease_summary_form.pdf")), "application/pdf"));
  }

  itemFile(u: SessionUser, code: string, id: string) {
    const t = tid(u);
    return this.tx.run(async (tx) => {
      const r = await this.item(tx, t, await this.batch(tx, t, code), id);
      const [f] = r.documentId ? await tx.select().from(files).where(and(eq(files.id, r.documentId), eq(files.tenantId, t))) : [];
      if (!f) throw leaseNotFound("This item has no document.");
      return { url: await this.storage.presignGet(f.key, f.filename ?? "contract"), contentType: f.contentType ?? undefined, fileName: f.filename ?? "contract" };
    });
  }

  // ─── Upload ──────────────────────────────────────────────────────────────
  create(u: SessionUser, b: z.infer<typeof CreateIn>) {
    need.prepare(u);
    const t = tid(u);
    for (const f of b.files) {
      if (!SHEET.test(f.name) && !DOC.test(f.name)) throw leaseInvalid(`${f.name}: upload .xlsx, .csv, .pdf, .docx or image files.`);
      if (b.kind === "documents" && !DOC.test(f.name)) throw leaseInvalid(`${f.name}: upload contracts as PDF, Word (.docx) or image files.`);
    }
    if (b.kind === "sheet" && b.files.filter((f) => SHEET.test(f.name)).length !== 1) throw leaseInvalid("Upload one .xlsx or .csv file (contracts may come with it).");
    return this.tx.run(async (tx) => {
      // reading needs no setup; drafts do (commit checks it). Without an entity yet, number from the batch count.
      const e = await entityOf(tx, t, true);
      const [n] = await tx.select({ n: count() }).from(leaseImportBatches).where(eq(leaseImportBatches.tenantId, t));
      const seq = Math.max(e?.importSeq ?? 0, n?.n ?? 0) + 1, id = newId(), code = `INT-${String(seq).padStart(4, "0")}`;
      if (e) await tenantScoped(tx, leaseEntities, t).update({ importSeq: seq }, eq(leaseEntities.id, e.id));
      const uploads = [], refs: FileRef[] = [];
      for (const f of b.files) {
        const up = await presignUpload(tx, this.storage, t, u.id, "lease-intake", `t/${t}/lease-intake/${id}/${newId()}/${f.name.replace(/[^\w.-]/g, "_").slice(0, 120)}`, f);
        const { key: _k, expiresAt: _e, ...rest } = up as typeof up & { expiresAt?: string };
        uploads.push({ name: f.name, ...rest });
        refs.push({ fileId: up.fileId, name: f.name, size: f.size, contentType: f.contentType, sha256: f.sha256 });
      }
      await tenantScoped(tx, leaseImportBatches, t).insert({
        id, code, kind: b.kind, fileName: b.files.map((f) => f.name).join(", ").slice(0, 500), sha256: b.files[0].sha256, size: b.files.reduce((s, f) => s + f.size, 0),
        status: "uploading", progress: 0, headers: [], mapping: {}, files: refs, templateVersion: "intake-2", createdBy: u.id,
      });
      await audit(tx, this.audit, "intake.upload", "leases.intake", id, { code, kind: b.kind, files: refs.map((f) => f.name) });
      return { code, uploads };
    });
  }

  async complete(u: SessionUser, code: string, c: z.infer<typeof CompleteAllIn>) {
    need.prepare(u);
    const t = tid(u);
    const out = await this.tx.run(async (tx) => {
      const b = await this.batch(tx, t, code, true);
      if (b.status !== "uploading") throw leaseInvalid("This upload is already complete.");
      const refs = b.files as FileRef[];
      for (const f of c.files) {
        if (!refs.some((r) => r.fileId === f.fileId)) throw leaseNotFound("Upload not found.");
        await completeUpload(tx, this.storage, t, "lease-intake", f);
      }
      if (c.files.length !== refs.length) throw leaseInvalid("Finish every file's upload first.");
      await tenantScoped(tx, leaseImportBatches, t).update({ status: "processing", progress: 0 }, eq(leaseImportBatches.id, b.id));
      if (b.kind === "sheet") await this.outbox.add(tx, { type: "leases.intake_parse", payload: { tenantId: t, batchId: b.id, stage: "parse", requestedBy: u.id } });
      else {
        const ins = await tenantScoped(tx, leaseImportRows, t).insert(refs.map((f, i) => ({
          batchId: b.id, row: i + 1, ref: f.name.replace(/\.[^.]+$/, "").slice(0, 200), name: f.name.slice(0, 200), values: {}, issues: [], status: "extracting", documentId: f.fileId, fileName: f.name,
        }))).returning({ id: leaseImportRows.id });
        for (const r of ins) await this.outbox.add(tx, { type: "leases.intake_extract", payload: { tenantId: t, batchId: b.id, itemId: r.id, requestedBy: u.id } });
      }
      await audit(tx, this.audit, "intake.complete", "leases.intake", b.id, { code });
      return this.one(tx, t, { ...b, status: "processing" });
    });
    await this.changed(t, code);
    return out;
  }

  // ─── Review ──────────────────────────────────────────────────────────────
  async setMapping(u: SessionUser, code: string, m: z.infer<typeof MappingIn>) {
    need.prepare(u);
    const t = tid(u);
    const out = await this.tx.run(async (tx) => {
      const b = await this.batch(tx, t, code, true);
      if (b.kind !== "sheet") throw leaseInvalid("Only spreadsheet imports have a mapping.");
      if (!["review", "failed"].includes(b.status)) throw leaseInvalid("This import can't be remapped now.");
      const known = new Set((b.sheets as { sheet: string }[]).map((s) => s.sheet));
      if (m.mapping.some((s) => !known.has(s.sheet))) throw leaseInvalid("Mapping refers to a sheet that isn't in the file.");
      const old = new Map((b.sheets as { sheet: string; samples?: unknown }[]).map((s) => [s.sheet, s.samples]));
      const sheets = m.mapping.map((s) => ({ ...s, samples: old.get(s.sheet) }));
      await tenantScoped(tx, leaseImportBatches, t).update({ sheets, preset: m.preset ?? b.preset, status: "processing", progress: 0 }, eq(leaseImportBatches.id, b.id));
      if (m.saveAs) {  // presets live on the entity
        if (!(await entityOf(tx, t))) throw leaseInvalid("Save the lease entity in Setup before saving a mapping.");
        const e = (await entityOf(tx, t, true))!;
        const id = `custom:${m.saveAs.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
        const columns = Object.fromEntries(m.mapping.flatMap((s) => Object.entries(s.columns).filter(([, k]) => k)));
        const mine = ((e.intakePresets as { id: string }[]) ?? []).filter((p) => p.id !== id);
        await tenantScoped(tx, leaseEntities, t).update({ intakePresets: [...mine, { id, label: m.saveAs, columns }] }, eq(leaseEntities.id, e.id));
      }
      await this.outbox.add(tx, { type: "leases.intake_parse", payload: { tenantId: t, batchId: b.id, stage: "map", requestedBy: u.id } });
      await audit(tx, this.audit, "intake.mapping", "leases.intake", b.id, { code, mapping: m.mapping, preset: m.preset, saveAs: m.saveAs });
      return this.one(tx, t, { ...b, sheets, status: "processing", progress: 0 });
    });
    await this.changed(t, code);
    return out;
  }

  async patchItem(u: SessionUser, code: string, id: string, body: z.infer<typeof PatchItemIn>) {
    need.prepare(u);
    const t = tid(u);
    const b = await this.tx.run(async (tx) => {
      const b = await this.batch(tx, t, code, true);
      const r = await this.item(tx, t, b, id, true);
      if (b.status !== "review" && !released(b, r)) throw leaseInvalid("This intake can't be edited now.");
      const it = serItem(r);
      if (["created", "extracting"].includes(it.status)) throw leaseInvalid("This item can't be edited now.");
      const { fields, arrays } = applyPatch(it, body);
      let target = {};
      if (body.leaseId) {  // the user picked the lease this document changes: the check job validates it
        const [l] = await tenantScoped(tx, leases, t).select(eq(leases.id, body.leaseId));
        if (!l) throw leaseNotFound("Lease not found.");
        fields.document_kind = { value: "amendment", source: "user" };
        target = { action: "amend", leaseId: l.id };
      }
      await tenantScoped(tx, leaseImportRows, t).update({ fields, arrays, status: "needs_review", ...target, ...(body.leaseId && { waitsFor: null }) }, eq(leaseImportRows.id, r.id));
      await audit(tx, this.audit, "intake.edit", "leases.intake", b.id, { code, item: id, fields: body.fields, arrays: body.arrays });
      return b;
    });
    await this.py.run("leases.intake_check", { tenantId: t, batchId: b.id, itemId: Number(id) });
    await this.changed(t, code);
    return this.tx.run(async (tx) => (await this.withTargets(tx, t, [await this.item(tx, t, b, id)]))[0]);
  }

  /**
   * Records one amendment item as a change on its lease and sends it to the reviewer (throws an AppError when the change
   * can't be recorded: no lease chosen, a change already pending, the engine's own checks). The document is filed on the lease.
   */
  private async recordChange(u: SessionUser, t: string, b: Batch, r: Row, approverId: string | undefined) {
    const it: Item = serItem(r);
    if (!approverId) throw leaseInvalid("Choose who approves the change.", "approver");
    if (!r.leaseId) throw leaseInvalid("Choose the lease this document changes.", "lease");
    const lease = await this.tx.run(async (tx) => {
      const [l] = await tenantScoped(tx, leases, t).select(eq(leases.id, r.leaseId!));
      if (!l) throw leaseNotFound("The lease this document changes no longer exists.");
      return l;
    });
    await this.register.addEvent(u, lease.id, eventOf(it, lease.rev), approverId);
    await this.tx.run(async (tx) => {
      await tenantScoped(tx, leaseImportRows, t).update({ status: "created", outcome: "amended", outcomeMessage: lease.code, message: null }, eq(leaseImportRows.id, r.id));
      const [f] = r.documentId ? await tx.select().from(files).where(and(eq(files.id, r.documentId), eq(files.tenantId, t))) : [];
      const [v] = await tenantScoped(tx, leaseVersions, t).select(eq(leaseVersions.leaseId, lease.id)).orderBy(desc(leaseVersions.n)).limit(1);
      const [dup] = f ? await tenantScoped(tx, leaseDocuments, t).select(eq(leaseDocuments.sha256, f.sha256 ?? "")) : [];
      if (f?.sha256 && v && !dup)
        await tenantScoped(tx, leaseDocuments, t).insert({
          id: newId(), leaseId: lease.id, versionN: v.n, name: f.filename ?? it.fileName ?? "amendment", size: f.size ?? 0, contentType: f.contentType ?? "application/octet-stream",
          sha256: f.sha256, kind: "amendment", storageKey: f.key, uploadedBy: b.createdBy,
        });
      await audit(tx, this.audit, "intake.change", "leases.intake", b.id, { code: b.code, item: it.id, leaseId: lease.id, lease: lease.code, event: it.fields.change_kind?.value });
    });
    return lease;
  }

  async approve(u: SessionUser, code: string, id: string) {
    need.prepare(u);
    const t = tid(u);
    const out = await this.tx.run(async (tx) => {
      const b = await this.batch(tx, t, code, true);
      if (b.status !== "review") throw leaseInvalid("This intake can't be approved now.");
      const it = serItem(await this.item(tx, t, b, id, true));
      if (it.status === "approved") return it;
      const why = approveBlock(it);
      if (why) throw leaseInvalid(why);
      await tenantScoped(tx, leaseImportRows, t).update({ status: "approved" }, eq(leaseImportRows.id, Number(id)));
      await audit(tx, this.audit, "intake.approve", "leases.intake", b.id, { code, item: id });
      return { ...it, status: "approved" };
    });
    await this.changed(t, code);
    return out;
  }

  async approveReady(u: SessionUser, code: string) {
    need.prepare(u);
    const t = tid(u);
    const out = await this.tx.run(async (tx) => {
      const b = await this.batch(tx, t, code, true);
      if (b.status !== "review") throw leaseInvalid("This intake can't be approved now.");
      const ready = await tenantScoped(tx, leaseImportRows, t).select(and(eq(leaseImportRows.batchId, b.id), eq(leaseImportRows.status, "ready")));
      const ok = ready.filter((r) => !approveBlock(serItem(r))).map((r) => r.id);
      if (ok.length) await tenantScoped(tx, leaseImportRows, t).update({ status: "approved" }, inArray(leaseImportRows.id, ok));
      await audit(tx, this.audit, "intake.approve_ready", "leases.intake", b.id, { code, approved: ok.length });
      return this.one(tx, t, b);
    });
    await this.changed(t, code);
    return out;
  }

  /** Confirm all: new leases become drafts (worker), changes go to the reviewer one by one (a failed one keeps its reason). */
  async commit(u: SessionUser, code: string, approverId?: string) {
    need.prepare(u);
    const t = tid(u);
    const { b, creates, changes } = await this.tx.run(async (tx) => {
      await requireSetup(tx, t);
      const b = await this.batch(tx, t, code, true);
      if (b.status !== "review") throw leaseInvalid("Review the leases first.");
      // confirm all: every item without errors is approved here
      const open = await tenantScoped(tx, leaseImportRows, t).select(and(eq(leaseImportRows.batchId, b.id), inArray(leaseImportRows.status, ["ready", "needs_review", "approved"])));
      const ok = open.filter((r) => r.status === "approved" || !approveBlock(serItem(r)));
      if (!ok.length) throw leaseInvalid("Nothing can be confirmed yet: fix the errors first.");
      const amends = ok.filter((r) => r.action === "amend"), creates = ok.filter((r) => r.action !== "amend");
      // A change to a lease that isn't approved yet (new in this upload, or a draft) waits; approving the lease releases it.
      const created = new Set(creates.map((r) => r.id));
      const targets = [...new Set(amends.map((r) => r.leaseId).filter((x): x is string => !!x))];
      const live = new Set(targets.length ? (await tenantScoped(tx, leaseVersions, t).select(and(inArray(leaseVersions.leaseId, targets), eq(leaseVersions.status, "approved")))).map((v) => v.leaseId) : []);
      const orphan = amends.filter((r) => !r.leaseId && r.waitsFor != null && !created.has(r.waitsFor));
      const waiting = amends.filter((r) => !orphan.includes(r) && (r.leaseId ? !live.has(r.leaseId) : r.waitsFor != null));
      const changes = amends.filter((r) => !orphan.includes(r) && !waiting.includes(r));
      if (changes.length && !approverId) throw leaseInvalid("Choose who approves the changes to existing leases.", "approver");
      await tenantScoped(tx, leaseImportRows, t).update({ status: "approved" }, inArray(leaseImportRows.id, [...creates, ...changes].map((r) => r.id)));
      if (waiting.length) await tenantScoped(tx, leaseImportRows, t).update({ status: "waiting", message: null }, inArray(leaseImportRows.id, waiting.map((r) => r.id)));
      if (orphan.length) await tenantScoped(tx, leaseImportRows, t).update({ status: "error", message: "The lease it changes wasn't confirmed in this upload. Confirm that lease, then upload this change again." }, inArray(leaseImportRows.id, orphan.map((r) => r.id)));
      await tenantScoped(tx, leaseImportBatches, t).update({ status: "committing", progress: 0, committedBy: u.id }, eq(leaseImportBatches.id, b.id));
      await audit(tx, this.audit, "intake.commit", "leases.intake", b.id, { code, leases: creates.length, changes: changes.length, waiting: waiting.length });
      return { b, creates, changes };
    });
    let failed = 0;
    for (const r of changes)
      try {
        await this.recordChange(u, t, b, r, approverId);
      } catch (e) {
        if (!(e instanceof AppError)) throw e;
        failed++;
        await this.tx.run((tx) => tenantScoped(tx, leaseImportRows, t).update({ status: "error", outcome: "failed", message: e.message.slice(0, 500) }, eq(leaseImportRows.id, r.id)));
      }
    const out = await this.tx.run(async (tx) => {
      const cur = await this.batch(tx, t, code, true);
      if (creates.length) await this.outbox.add(tx, { type: "leases.intake_commit", payload: { tenantId: t, batchId: b.id, itemIds: null, requestedBy: u.id } });
      else await tenantScoped(tx, leaseImportBatches, t).update({ status: "done", progress: 100, committedAt: new Date() }, eq(leaseImportBatches.id, b.id));
      if (changes.length) await audit(tx, this.audit, "intake.changes", "leases.intake", b.id, { code, recorded: changes.length - failed, failed });
      return this.one(tx, t, { ...cur, ...(creates.length ? { status: "committing", progress: 0 } : { status: "done", progress: 100 }) });
    });
    await this.changed(t, code);
    return out;
  }

  /** Single-contract prefill: one approved item -> one draft now (the wizard opens it at step 2). */
  async draft(u: SessionUser, code: string, id: string, approverId?: string) {
    need.prepare(u);
    const t = tid(u);
    const amend = await this.tx.run(async (tx) => {
      const b = await this.batch(tx, t, code);
      const r = await this.item(tx, t, b, id, true);
      return r.action === "amend" ? { b, r } : null;
    });
    if (amend) {  // a change to an existing lease: straight to the reviewer, then the lease page shows it pending
      const it = serItem(amend.r);
      if (it.status === "created" && amend.r.leaseId) return { leaseId: amend.r.leaseId };
      if (amend.b.status !== "review" && !released(amend.b, amend.r)) throw leaseInvalid("This upload can't be confirmed now.");
      const why = approveBlock(it);
      if (why) throw leaseInvalid(why);
      await this.tx.run((tx) => requireSetup(tx, t));
      // its lease isn't approved yet: the change waits, and approving the lease releases it
      const waits = await this.tx.run(async (tx) => amend.r.leaseId
        ? !(await tenantScoped(tx, leaseVersions, t).select(and(eq(leaseVersions.leaseId, amend.r.leaseId), eq(leaseVersions.status, "approved"))).limit(1)).length
        : amend.r.waitsFor != null);
      if (waits) {
        if (!amend.r.leaseId) throw leaseInvalid("Confirm the new lease it changes first, or use Confirm all. This change then waits for that lease to be approved.", "lease");
        await this.tx.run(async (tx) => {
          await tenantScoped(tx, leaseImportRows, t).update({ status: "waiting", message: null }, eq(leaseImportRows.id, amend.r.id));
          await audit(tx, this.audit, "intake.wait", "leases.intake", amend.b.id, { code, item: id, leaseId: amend.r.leaseId });
        });
        await this.changed(t, code);
        return { leaseId: amend.r.leaseId, waiting: true };
      }
      const lease = await this.recordChange(u, t, amend.b, amend.r, approverId);
      await this.changed(t, code);
      return { leaseId: lease.id };
    }
    const b = await this.tx.run(async (tx) => {
      const b = await this.batch(tx, t, code);
      const it = serItem(await this.item(tx, t, b, id, true));
      if (it.status !== "created") await requireSetup(tx, t);
      if (it.status === "created" && it.leaseId) return { ...b, done: it.leaseId };
      if (it.status !== "approved") {  // confirming or editing approves it: no separate approve step
        const why = approveBlock(it);
        if (why) throw leaseInvalid(why);
        await tenantScoped(tx, leaseImportRows, t).update({ status: "approved" }, eq(leaseImportRows.id, Number(id)));
      }
      return b;
    });
    if ("done" in b) return { leaseId: b.done };
    const r = await this.py.run("leases.intake_commit", { tenantId: t, batchId: b.id, itemIds: [Number(id)], requestedBy: u.id });
    await this.changed(t, code);
    if (!r.leaseIds[0]) {
      const msg = await this.tx.run(async (tx) => (await this.item(tx, t, b, id)).message);
      throw leaseInvalid(msg || "The draft couldn't be created.");
    }
    await this.tx.run((tx) => audit(tx, this.audit, "intake.draft", "leases.intake", b.id, { code, item: id, leaseId: r.leaseIds[0] }));
    return { leaseId: r.leaseIds[0] };
  }

  async cancel(u: SessionUser, code: string) {
    need.prepare(u);
    const t = tid(u);
    const out = await this.tx.run(async (tx) => {
      const b = await this.batch(tx, t, code, true);
      if (["done", "committing"].includes(b.status)) throw leaseInvalid("This intake can't be cancelled now.");
      await tenantScoped(tx, leaseImportBatches, t).update({ status: "cancelled" }, eq(leaseImportBatches.id, b.id));
      await audit(tx, this.audit, "intake.cancel", "leases.intake", b.id, { code });
      return this.one(tx, t, { ...b, status: "cancelled" });
    });
    await this.changed(t, code);
    return out;
  }
}
