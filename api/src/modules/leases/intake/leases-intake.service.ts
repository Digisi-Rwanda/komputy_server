import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Inject, Injectable } from "@nestjs/common";
import { and, asc, count, desc, eq, gte, inArray, isNotNull, ne, sum } from "drizzle-orm";
import type { z } from "zod";
import { ENV, type Env } from "@/core/config/env";
import { AuditService } from "@/core/db/audit";
import type { Tx } from "@/core/db/db";
import { newId } from "@/core/db/ids";
import { OutboxService } from "@/core/db/outbox";
import { tenantScoped } from "@/core/db/tenant";
import { TxService } from "@/core/db/tx";
import type { SessionUser } from "@/core/http/context";
import { RealtimeService } from "@/core/realtime/realtime.service";
import { StorageService } from "@/core/storage/storage.service";
import { files, leaseEntities, leaseImportBatches, leaseImportRows, tenants } from "@/db/schema";
import { audit, completeUpload, entityOf, iso, leaseInvalid, leaseNotFound, need, presignUpload, putDownload, requireSetup, tid } from "../common";
import { LeasesPyJobs } from "../py-jobs";
import { LeasesImportsService } from "../imports/leases-imports.service";
import type { CompleteAllIn, CreateIn, MappingIn, MODELS, PatchItemIn } from "./leases-intake.dto";
import { FIELDS, PRESETS } from "./fields";
import { applyPatch, approveBlock, counts, providers, serItem } from "./intake-logic";

type Batch = typeof leaseImportBatches.$inferSelect;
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
 */
@Injectable()
export class LeasesIntakeService {
  constructor(
    private readonly tx: TxService, private readonly outbox: OutboxService, private readonly audit: AuditService, private readonly storage: StorageService,
    private readonly rt: RealtimeService, private readonly py: LeasesPyJobs, private readonly imports: LeasesImportsService, @Inject(ENV) private readonly env: Env,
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

  private async ser(tx: Tx, t: string, bs: Batch[], withItems: boolean) {
    const rs = bs.length ? await tenantScoped(tx, leaseImportRows, t).select(inArray(leaseImportRows.batchId, bs.map((b) => b.id))).orderBy(asc(leaseImportRows.row)) : [];
    return bs.map((b) => {
      const mine = rs.filter((r) => r.batchId === b.id);
      const sheets = b.sheets as unknown[];
      return {
        code: b.code, kind: b.kind as (typeof KINDS)[number], status: b.status, progress: b.progress, total: mine.length, createdAt: iso(b.createdAt) ?? "", createdBy: b.createdBy,
        fileNames: (b.files as FileRef[]).map((f) => f.name), counts: counts(mine), preset: b.preset,
        ...(b.kind === "sheet" && sheets.length && { mapping: sheets as never }),
        ...(withItems && { items: mine.map(serItem) }),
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
      if (b.status !== "review") throw leaseInvalid("This intake can't be edited now.");
      const r = await this.item(tx, t, b, id, true);
      const it = serItem(r);
      if (["created", "extracting"].includes(it.status)) throw leaseInvalid("This item can't be edited now.");
      const { fields, arrays } = applyPatch(it, body);
      await tenantScoped(tx, leaseImportRows, t).update({ fields, arrays, status: "needs_review" }, eq(leaseImportRows.id, r.id));
      await audit(tx, this.audit, "intake.edit", "leases.intake", b.id, { code, item: id, fields: body.fields, arrays: body.arrays });
      return b;
    });
    await this.py.run("leases.intake_check", { tenantId: t, batchId: b.id, itemId: Number(id) });
    await this.changed(t, code);
    return this.tx.run(async (tx) => serItem(await this.item(tx, t, b, id)));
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

  async commit(u: SessionUser, code: string) {
    need.prepare(u);
    const t = tid(u);
    const out = await this.tx.run(async (tx) => {
      await requireSetup(tx, t);
      const b = await this.batch(tx, t, code, true);
      if (b.status !== "review") throw leaseInvalid("Review the leases first.");
      // confirm all: every item without errors is approved here
      const open = await tenantScoped(tx, leaseImportRows, t).select(and(eq(leaseImportRows.batchId, b.id), inArray(leaseImportRows.status, ["ready", "needs_review", "approved"])));
      const ok = open.filter((r) => r.status === "approved" || !approveBlock(serItem(r))).map((r) => r.id);
      if (!ok.length) throw leaseInvalid("No lease can be created yet: fix the errors first.");
      await tenantScoped(tx, leaseImportRows, t).update({ status: "approved" }, inArray(leaseImportRows.id, ok));
      await tenantScoped(tx, leaseImportBatches, t).update({ status: "committing", progress: 0, committedBy: u.id }, eq(leaseImportBatches.id, b.id));
      await this.outbox.add(tx, { type: "leases.intake_commit", payload: { tenantId: t, batchId: b.id, itemIds: null, requestedBy: u.id } });
      await audit(tx, this.audit, "intake.commit", "leases.intake", b.id, { code });
      return this.one(tx, t, { ...b, status: "committing", progress: 0 });
    });
    await this.changed(t, code);
    return out;
  }

  /** Single-contract prefill: one approved item -> one draft now (the wizard opens it at step 2). */
  async draft(u: SessionUser, code: string, id: string) {
    need.prepare(u);
    const t = tid(u);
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
