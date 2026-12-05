import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Injectable } from "@nestjs/common";
import { and, asc, desc, eq, inArray, isNotNull, isNull, ne, sql } from "drizzle-orm";
import type { z } from "zod";
import { AuditService } from "@/core/db/audit";
import type { Tx } from "@/core/db/db";
import { newId } from "@/core/db/ids";
import { tenantScoped } from "@/core/db/tenant";
import { TxService } from "@/core/db/tx";
import { AppError, badRequest, notFound } from "@/core/http/errors";
import { StorageService } from "@/core/storage/storage.service";
import { eclCollateralTypes, eclSegments, eclTemplates, eclThresholds, files, users } from "@/db/schema";
import { THRESHOLDS } from "@/domain/ecl";
import { DEFAULTS_KIND, rows, type WsUser } from "../shared";
import type { CreateCollateral, CreateSegment, Defaults, Thresholds, UpdateCollateral, UpdateSegment } from "./ecl-setup.dto";

// dist (build copies them), src under tsx, or src from the api root (tsup --watch drops copied assets on rebuild).
const templateFile = (name: string) => [join(__dirname, "ecl-template-assets"), join(__dirname, "assets"), join(process.cwd(), "src/modules/ecl/setup/assets")].map((d) => join(d, name)).find((f) => existsSync(f));
const day = (d: Date) => d.toISOString().slice(0, 10);
const taken = (what: string, names: string[]) => new AppError(409, `${what}_name_taken`, names.length > 1 ? `Already exist: ${names.sort().join(", ")}` : `A ${what.replace("_", " ")} named '${names[0]}' already exists in this workspace.`, { name: "Name taken" });
const segCode = (name: string) => name.trim().toUpperCase().replace(/[^A-Z0-9_]/g, "_").slice(0, 20);

/** Segments, collateral types, PD thresholds and input templates (engine segments/*, collateral/*, runs/thresholds.py). */
@Injectable()
export class EclSetupService {
  constructor(private readonly tx: TxService, private readonly audit: AuditService, private readonly storage: StorageService) {}

  all(u: WsUser) {
    return this.tx.run(async (tx) => ({
      segments: await this.segmentsIn(tx, u.tenantId), collateral: await this.collateralIn(tx, u.tenantId),
      thresholds: await this.thresholdsIn(tx, u.tenantId), templates: await this.templatesIn(tx, u.tenantId),
    }));
  }

  // ── segments
  segments(u: WsUser) { return this.tx.run((tx) => this.segmentsIn(tx, u.tenantId)); }

  private async segmentsIn(tx: Tx, tenantId: string) {
    // runsCount: computed runs with loans in the segment; loans: count in the latest computed run.
    const list = await rows<{ id: string; name: string; code: string | null; is_active: boolean; created_at: Date; updated_at: Date; runs_count: number; loans: number }>(tx, sql`
      with latest as (select id from ecl_runs where tenant_id = ${tenantId} and deleted_at is null and status in ('complete','needs_review','returned','signed_off')
                      order by created_at desc limit 1)
      select s.id, s.name, s.code, s.is_active, s.created_at, s.updated_at,
        (select count(distinct l.run_id)::int from ecl_loan_summaries l join ecl_runs r on r.id = l.run_id
          where l.tenant_id = s.tenant_id and l.segment = s.name and r.deleted_at is null and r.status in ('complete','needs_review','returned','signed_off','archived')) as runs_count,
        (select count(*)::int from ecl_loan_summaries l where l.tenant_id = s.tenant_id and l.segment = s.name and l.run_id = (select id from latest)) as loans
      from ecl_segments s where s.tenant_id = ${tenantId} and s.deleted_at is null order by s.name`);
    // shortcut: source is "manual" until ecl_segments.source exists (SCHEMA_REQUESTS).
    return list.map((s) => ({ id: s.id, name: s.name, code: s.code, active: s.is_active, runsCount: s.runs_count, loans: s.loans, source: "manual" as const, createdAt: new Date(s.created_at).toISOString(), updated: day(new Date(s.updated_at)) }));
  }

  private async segmentOrThrow(tx: Tx, tenantId: string, id: string) {
    const [s] = await tenantScoped(tx, eclSegments, tenantId).select(and(eq(eclSegments.id, id), isNull(eclSegments.deletedAt)));
    if (!s) throw notFound("Segment");
    return s;
  }

  private async segmentNamesTaken(tx: Tx, tenantId: string, names: string[], except?: string) {
    const hit = await tenantScoped(tx, eclSegments, tenantId).select(and(inArray(eclSegments.name, names), isNull(eclSegments.deletedAt), except ? ne(eclSegments.id, except) : undefined));
    if (hit.length) throw taken("segment", hit.map((h) => h.name));
  }

  createSegments(u: WsUser, items: z.infer<typeof CreateSegment>[]) {
    return this.tx.run(async (tx) => {
      const names = items.map((i) => i.name.trim());
      if (new Set(names.map((n) => n.toLowerCase())).size !== names.length) throw new AppError(400, "duplicate_names", "Duplicate segment names in batch.");
      await this.segmentNamesTaken(tx, u.tenantId, names);
      const ids = items.map(() => newId());
      await tenantScoped(tx, eclSegments, u.tenantId).insert(items.map((i, k) => ({ id: ids[k], name: i.name.trim(), code: i.code?.trim() || segCode(i.name), createdByUserId: u.id })));
      await this.audit.record(tx, { action: "ecl.setup.segment_create", entity: "ecl.segment", entityId: ids.length === 1 ? ids[0] : null, after: { names } });
      return (await this.segmentsIn(tx, u.tenantId)).filter((s) => ids.includes(s.id));
    });
  }

  updateSegment(u: WsUser, id: string, b: z.infer<typeof UpdateSegment>) {
    return this.tx.run(async (tx) => {
      const s = await this.segmentOrThrow(tx, u.tenantId, id);
      if (b.name !== undefined) await this.segmentNamesTaken(tx, u.tenantId, [b.name.trim()], id);
      const set = { updatedAt: new Date(), ...(b.name !== undefined && { name: b.name.trim() }), ...(b.code !== undefined && { code: b.code?.trim() || null }), ...(b.isActive !== undefined && { isActive: b.isActive }) };
      await tenantScoped(tx, eclSegments, u.tenantId).update(set, eq(eclSegments.id, id));
      await this.audit.record(tx, { action: "ecl.setup.segment_update", entity: "ecl.segment", entityId: id, before: { name: s.name, code: s.code, isActive: s.isActive }, after: b });
      return (await this.segmentsIn(tx, u.tenantId)).find((x) => x.id === id)!;
    });
  }

  deleteSegment(u: WsUser, id: string) {
    return this.tx.run(async (tx) => {
      const s = await this.segmentOrThrow(tx, u.tenantId, id);
      await tenantScoped(tx, eclSegments, u.tenantId).update({ deletedAt: new Date() }, eq(eclSegments.id, id));
      await this.audit.record(tx, { action: "ecl.setup.segment_delete", entity: "ecl.segment", entityId: id, before: { name: s.name } });
      return { ok: true as const };
    });
  }

  // ── collateral types
  collateral(u: WsUser) { return this.tx.run((tx) => this.collateralIn(tx, u.tenantId)); }

  private async collateralIn(tx: Tx, tenantId: string) {
    const list = await tenantScoped(tx, eclCollateralTypes, tenantId).select(isNull(eclCollateralTypes.deletedAt)).orderBy(asc(eclCollateralTypes.name));
    // Latest computed run's per-type collateral total (written by the compute worker into ecl_runs.settings).
    const [last] = await rows<{ used: Record<string, number> | null }>(tx, sql`select settings->'collateralUsed' as used from ecl_runs
      where tenant_id = ${tenantId} and deleted_at is null and status in ('complete','needs_review','returned','signed_off') order by finished_at desc nulls last limit 1`);
    // File columns match workspace names case-insensitively (workers ecl_rules._key).
    const key = (n: string) => n.replace(/[\s_]+/g, " ").trim().toLowerCase();
    const used = new Map(Object.entries(last?.used ?? {}).map(([k, v]) => [key(k), v]));
    return list.map((c) => ({ id: c.id, name: c.name, haircut: c.haircut, timeToRealize: c.timeToRealize, isActive: c.isActive, usedLastRun: used.has(key(c.name)) ? String(used.get(key(c.name))) : null, createdAt: c.createdAt.toISOString(), updated: day(c.updatedAt) }));
  }

  private async collateralNamesTaken(tx: Tx, tenantId: string, names: string[], except?: string) {
    const hit = await tenantScoped(tx, eclCollateralTypes, tenantId).select(and(inArray(eclCollateralTypes.name, names), isNull(eclCollateralTypes.deletedAt), except ? ne(eclCollateralTypes.id, except) : undefined));
    if (hit.length) throw taken("collateral_type", hit.map((h) => h.name));
  }

  createCollateral(u: WsUser, items: z.infer<typeof CreateCollateral>[]) {
    return this.tx.run(async (tx) => {
      const names = items.map((i) => i.name.trim());
      if (new Set(names.map((n) => n.toLowerCase())).size !== names.length) throw new AppError(400, "duplicate_names", "Duplicate collateral type names in batch.");
      await this.collateralNamesTaken(tx, u.tenantId, names);
      const ids = items.map(() => newId());
      await tenantScoped(tx, eclCollateralTypes, u.tenantId).insert(items.map((i, k) => ({ id: ids[k], name: i.name.trim(), haircut: i.haircut, timeToRealize: i.timeToRealize, createdByUserId: u.id })));
      await this.audit.record(tx, { action: "ecl.setup.collateral_create", entity: "ecl.collateral_type", entityId: ids.length === 1 ? ids[0] : null, after: { items } });
      return (await this.collateralIn(tx, u.tenantId)).filter((c) => ids.includes(c.id));
    });
  }

  updateCollateral(u: WsUser, id: string, b: z.infer<typeof UpdateCollateral>) {
    return this.tx.run(async (tx) => {
      const ct = tenantScoped(tx, eclCollateralTypes, u.tenantId);
      const [c] = await ct.select(and(eq(eclCollateralTypes.id, id), isNull(eclCollateralTypes.deletedAt)));
      if (!c) throw notFound("Collateral type");
      if (b.name !== undefined) await this.collateralNamesTaken(tx, u.tenantId, [b.name.trim()], id);
      await ct.update({ updatedAt: new Date(), ...(b.name !== undefined && { name: b.name.trim() }), ...(b.haircut !== undefined && { haircut: b.haircut }), ...(b.timeToRealize !== undefined && { timeToRealize: b.timeToRealize }), ...(b.isActive !== undefined && { isActive: b.isActive }) }, eq(eclCollateralTypes.id, id));
      await this.audit.record(tx, { action: "ecl.setup.collateral_update", entity: "ecl.collateral_type", entityId: id, before: { name: c.name, haircut: c.haircut, timeToRealize: c.timeToRealize }, after: b });
      return (await this.collateralIn(tx, u.tenantId)).find((x) => x.id === id)!;
    });
  }

  deleteCollateral(u: WsUser, id: string) {
    return this.tx.run(async (tx) => {
      const ct = tenantScoped(tx, eclCollateralTypes, u.tenantId);
      const [c] = await ct.select(and(eq(eclCollateralTypes.id, id), isNull(eclCollateralTypes.deletedAt)));
      if (!c) throw notFound("Collateral type");
      await ct.update({ deletedAt: new Date() }, eq(eclCollateralTypes.id, id));
      await this.audit.record(tx, { action: "ecl.setup.collateral_delete", entity: "ecl.collateral_type", entityId: id, before: { name: c.name } });
      return { ok: true as const };
    });
  }

  // ── thresholds (one live row per tenant, created with the platform defaults)
  thresholds(u: WsUser) { return this.tx.run((tx) => this.thresholdsIn(tx, u.tenantId)); }

  private async thresholdRow(tx: Tx, tenantId: string) {
    const t = tenantScoped(tx, eclThresholds, tenantId);
    const [row] = await t.select(isNull(eclThresholds.deletedAt));
    if (row) return row;
    await t.insert({ id: newId() });
    return (await t.select(isNull(eclThresholds.deletedAt)))[0];
  }

  private async thresholdsIn(tx: Tx, tenantId: string) {
    const row = await this.thresholdRow(tx, tenantId);
    const values = Object.fromEntries(THRESHOLDS.map((d) => [d.key, String(row[d.key])]));
    const defaults = Object.fromEntries(THRESHOLDS.map((d) => [d.key, d.def]));
    const old = await tenantScoped(tx, eclThresholds, tenantId).select(isNotNull(eclThresholds.deletedAt)).orderBy(desc(eclThresholds.version)).limit(10);
    const ids = [row, ...old].map((r) => r.changedByUserId).filter((x): x is string => !!x);
    const by = ids.length ? await tx.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, ids)) : [];
    const who = (id: string | null) => by.find((b) => b.id === id)?.name ?? null;
    const stamp = (r: typeof row) => ({ version: r.version, changedBy: who(r.changedByUserId), changedAt: r.updatedAt.toISOString() });
    return {
      values, defaults, rows: THRESHOLDS.map((d) => ({ ...d, value: values[d.key], def: d.def })), updatedAt: row.updatedAt.toISOString(), ...stamp(row),
      history: old.map((r) => ({ ...stamp(r), values: Object.fromEntries(THRESHOLDS.map((d) => [d.key, String(r[d.key])])) })),
    };
  }

  putThresholds(u: WsUser, b: z.infer<typeof Thresholds>) {
    return this.tx.run(async (tx) => {
      const row = await this.thresholdRow(tx, u.tenantId);
      const before = Object.fromEntries(THRESHOLDS.map((d) => [d.key, String(row[d.key])]));
      // G2: a new version per change; the old row stays as history (soft-deleted, so the one-live-row index holds).
      await tenantScoped(tx, eclThresholds, u.tenantId).update({ deletedAt: new Date() }, eq(eclThresholds.id, row.id));
      await tenantScoped(tx, eclThresholds, u.tenantId).insert({ id: newId(), ...b, version: row.version + 1, changedByUserId: u.id });
      await this.audit.record(tx, { action: "ecl.setup.thresholds_change", entity: "ecl.thresholds", entityId: row.id, before, after: b });
      return this.thresholdsIn(tx, u.tenantId);
    });
  }

  // ── templates (PD/LGD/EAD workbook layouts)
  templates(u: WsUser) { return this.tx.run((tx) => this.templatesIn(tx, u.tenantId)); }

  private async templatesIn(tx: Tx, tenantId: string) {
    const list = await tenantScoped(tx, eclTemplates, tenantId).select(and(isNull(eclTemplates.deletedAt), ne(eclTemplates.kind, DEFAULTS_KIND))).orderBy(asc(eclTemplates.kind), asc(eclTemplates.version));
    return list.map((t) => ({ id: t.id, kind: t.kind, name: t.name, version: t.version, isDefault: t.isDefault, hasFile: !!t.fileId, mapping: t.mapping, updatedAt: t.updatedAt.toISOString() }));
  }

  /** Presigned GET of the workspace's default template for a kind. shortcut: the engine's bundled templates are not mirrored to S3; seed/upload a files row per kind. */
  templateDownload(u: WsUser, kind: string) {
    return this.tx.run(async (tx) => {
      const k = kind.toUpperCase();
      if (!["PD", "LGD", "EAD"].includes(k)) throw badRequest("Template kind must be PD, LGD, or EAD.");
      const [t] = await tenantScoped(tx, eclTemplates, u.tenantId).select(and(eq(eclTemplates.kind, k), eq(eclTemplates.isDefault, true), isNull(eclTemplates.deletedAt)));
      const [f] = t?.fileId ? await tx.select().from(files).where(and(eq(files.id, t.fileId), eq(files.status, "uploaded"))) : [];
      const name = `ECL_${k}_template.xlsx`;
      // G3: no workspace template → the built-in one (sample headers + one example row), mirrored to storage on first use.
      const key = f?.key ?? `templates/ecl/${name}`;
      const file = templateFile(name);
      if (!f && !file) throw new AppError(404, "template_not_found", `Template ${k} not found.`);
      if (!f && !(await this.storage.head(key))) await this.storage.put(key, readFileSync(file!), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
      return { url: await this.storage.presignGet(key, name), expiresAt: new Date(Date.now() + 300_000).toISOString() };
    });
  }

  // ── defaults (E8): one ecl_templates row of kind DEFAULTS, values in `mapping` (no settings table; SCHEMA_REQUESTS if one is wanted)
  defaults(u: WsUser) { return this.tx.run((tx) => this.defaultsIn(tx, u.tenantId)); }

  private async defaultsIn(tx: Tx, tenantId: string) {
    const [row] = await tenantScoped(tx, eclTemplates, tenantId).select(and(eq(eclTemplates.kind, DEFAULTS_KIND), isNull(eclTemplates.deletedAt))).limit(1);
    const [t] = await rows<{ currency: string }>(tx, sql`select currency from tenants where id = ${tenantId}`);
    const m = (row?.mapping ?? {}) as { currency?: string; reviewerId?: string | null };
    const reviewers = await rows<{ id: string; name: string }>(tx, sql`
      select u.id, u.name from tenant_memberships m join users u on u.id = m.user_id
      left join member_service_roles s on s.membership_id = m.id and s.service = 'ecl'
      where m.tenant_id = ${tenantId} and m.status = 'active' and u.is_active and (m.workspace_role in ('owner','admin') or s.role = 'reviewer')
      order by u.name`);
    return {
      currency: m.currency ?? t?.currency ?? "USD",
      reviewerId: m.reviewerId && reviewers.some((r) => r.id === m.reviewerId) ? m.reviewerId : null,
      reviewers,
      updatedAt: row?.updatedAt.toISOString() ?? null,
    };
  }

  putDefaults(u: WsUser, b: z.infer<typeof Defaults>) {
    return this.tx.run(async (tx) => {
      const before = await this.defaultsIn(tx, u.tenantId);
      if (b.reviewerId && !before.reviewers.some((r) => r.id === b.reviewerId)) throw new AppError(422, "invalid_reviewer", "Pick a reviewer who can sign off ECL runs.", { reviewerId: "Not a reviewer" });
      const t = tenantScoped(tx, eclTemplates, u.tenantId);
      const mapping = { currency: b.currency, reviewerId: b.reviewerId };
      const [row] = await t.select(and(eq(eclTemplates.kind, DEFAULTS_KIND), isNull(eclTemplates.deletedAt))).limit(1).for("update");
      if (row) await t.update({ mapping, updatedAt: new Date() }, eq(eclTemplates.id, row.id));
      else await t.insert({ id: newId(), kind: DEFAULTS_KIND, name: "Run defaults", mapping, createdByUserId: u.id });
      await this.audit.record(tx, { action: "ecl.setup.defaults", entity: "ecl.setup", entityId: u.tenantId, before: { currency: before.currency, reviewerId: before.reviewerId }, after: mapping });
      return this.defaultsIn(tx, u.tenantId);
    });
  }
}
