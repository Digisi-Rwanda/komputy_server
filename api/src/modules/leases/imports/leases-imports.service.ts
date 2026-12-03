import { Injectable } from "@nestjs/common";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import type { z } from "zod";
import { AuditService } from "@/core/db/audit";
import type { Tx } from "@/core/db/db";
import { newId } from "@/core/db/ids";
import { OutboxService } from "@/core/db/outbox";
import { tenantScoped } from "@/core/db/tenant";
import { TxService } from "@/core/db/tx";
import type { SessionUser } from "@/core/http/context";
import { StorageService } from "@/core/storage/storage.service";
import { leaseEntities, leaseImportBatches, leaseImportRows, leases, leaseVersions } from "@/db/schema";
import { pendingOf } from "@/domain/leases";
import {
  approverIds, audit, completeUpload, entityOf, iso, leaseConflict, leaseForbidden, leaseInvalid, leaseNotFound, nameMap, need, notify, presignUpload, putDownload, requireSetup, rows, tid, toCsv,
  type CompleteIn, type UploadIn,
} from "../common";

export const TEMPLATE_VERSION = "LL-LEASES-1.0";
export const COLUMNS: [string, string, boolean][] = [
  ["lease_ref", "Lease reference", true], ["name", "Lease name", true], ["asset_class", "Asset class", true], ["lessor", "Lessor", true], ["location", "Location", false],
  ["currency", "Currency", true], ["commencement_date", "Commencement date", true], ["end_date", "End date", true], ["payment_amount", "Payment amount", true],
  ["frequency", "Frequency", true], ["timing", "Timing", true], ["rent_free_months", "Rent free months", false], ["escalation_pct", "Escalation %", false],
  ["escalation_every_months", "Escalation every (months)", false], ["discount_rate_pct", "Discount rate %", false], ["initial_direct_costs", "Initial direct costs", false],
  ["incentives", "Incentives received", false], ["restoration_estimate", "Restoration estimate", false], ["exemption", "Exemption", false],
];
const TEMPLATE = [
  COLUMNS.map((c) => c[0]),
  ["HQ-01", "Head office Kigali", "property", "Vision City Estates", "Kigali", "RWF", "2027-01-01", "2031-12-31", "4500000", "monthly", "advance", "2", "5", "12", "", "1200000", "0", "8000000", "none"],
  ["FLEET-07", "Toyota Hilux ×4", "vehicles", "Rwanda Motor Leasing", "Kigali", "RWF", "2027-02-01", "2030-01-31", "1850000", "monthly", "arrears", "0", "", "", "14.5", "0", "0", "0", "none"],
];
type Issue = { severity: string; column?: string | null; message: string };

/**
 * Workflow: POST (presign, status uploading) → complete (parsing; leases.import_validate stage parse + auto-map → mapping)
 * → PUT mapping (validating; leases.import_validate validates → validated) → accept warnings → commit (committing; leases.import_commit
 * → committed) → retry failed / submit all for review. Python owns parsing, row rules and commit; Nest owns the states.
 */
@Injectable()
export class LeasesImportsService {
  constructor(private readonly tx: TxService, private readonly outbox: OutboxService, private readonly audit: AuditService, private readonly storage: StorageService) {}

  private async batch(tx: Tx, t: string, code: string, lock = false) {
    const q = tenantScoped(tx, leaseImportBatches, t).select(eq(leaseImportBatches.code, code));
    const [b] = lock ? await q.for("update") : await q;
    if (!b) throw leaseNotFound("Import not found.");
    return b;
  }

  private async ser(tx: Tx, t: string, bs: (typeof leaseImportBatches.$inferSelect)[], withRows: boolean) {
    const names = await nameMap(tx, t);
    const rs = bs.length ? await tenantScoped(tx, leaseImportRows, t).select(inArray(leaseImportRows.batchId, bs.map((b) => b.id))).orderBy(asc(leaseImportRows.row)) : [];
    return bs.map((b) => {
      const mine = rs.filter((r) => r.batchId === b.id), iss = mine.flatMap((r) => r.issues as Issue[]);
      return {
        id: b.code, fileName: b.fileName, sha256: b.sha256, size: b.size, status: b.status, progress: b.progress, headers: b.headers as string[], mapping: b.mapping as Record<string, string>,
        warningsAccepted: b.warningsAccepted, createdBy: b.createdBy, createdByName: names.get(b.createdBy) ?? "", createdAt: iso(b.createdAt), committedBy: b.committedBy, committedAt: iso(b.committedAt),
        templateVersion: b.templateVersion, rowCount: mine.length, errors: iss.filter((i) => i.severity === "error").length, warnings: iss.filter((i) => i.severity === "warning").length,
        ...(withRows && { rows: mine.map((r) => ({ row: r.row, ref: r.ref, name: r.name, values: r.values as Record<string, unknown>, issues: r.issues as Issue[], action: r.action, leaseId: r.leaseId, outcome: r.outcome, outcomeMessage: r.outcomeMessage })) }),
      };
    });
  }

  fields() { return COLUMNS.map(([key, label, required]) => ({ key, label, required })); }

  list(u: SessionUser) {
    const t = tid(u);
    return this.tx.run(async (tx) => this.ser(tx, t, await tenantScoped(tx, leaseImportBatches, t).select(eq(leaseImportBatches.kind, "legacy")).orderBy(desc(leaseImportBatches.createdAt)), false));
  }
  get(u: SessionUser, code: string) {
    const t = tid(u);
    return this.tx.run(async (tx) => (await this.ser(tx, t, [await this.batch(tx, t, code)], true))[0]);
  }

  template(u: SessionUser) {
    const t = tid(u);
    return this.tx.run((tx) => putDownload(tx, this.storage, t, u.id, "lease-exports", `komputy_leases_template_${TEMPLATE_VERSION}.csv`, toCsv(TEMPLATE)));
  }

  errorsCsv(u: SessionUser, code: string) {
    const t = tid(u);
    return this.tx.run(async (tx) => {
      const [b] = await this.ser(tx, t, [await this.batch(tx, t, code)], true);
      const out: (string | number)[][] = [[...b.headers, "row", "severity", "column", "message"]];
      for (const r of b.rows ?? []) for (const i of r.issues) out.push([...b.headers.map((h) => String(r.values[h] ?? "")), r.row, i.severity, i.column ?? "", i.message]);
      return putDownload(tx, this.storage, t, u.id, "lease-exports", `${code}_errors.csv`, toCsv(out));
    });
  }

  create(u: SessionUser, f: z.infer<typeof UploadIn>) {
    need.prepare(u);
    const t = tid(u);
    if (!/\.(csv|xlsx|xlsm)$/i.test(f.name)) throw leaseInvalid("Upload a .csv or .xlsx file.");
    return this.tx.run(async (tx) => {
      await requireSetup(tx, t);
      const [dup] = await tenantScoped(tx, leaseImportBatches, t).select(and(eq(leaseImportBatches.sha256, f.sha256), eq(leaseImportBatches.status, "committed")));
      if (dup) throw leaseConflict(`This exact file was already imported on ${dup.committedAt ? iso(dup.committedAt)!.slice(0, 10) : ""} (batch ${dup.code}).`);
      const e = (await entityOf(tx, t, true))!;
      const seq = e.importSeq + 1, id = newId(), code = `IMP-${String(seq).padStart(4, "0")}`;
      await tenantScoped(tx, leaseEntities, t).update({ importSeq: seq }, eq(leaseEntities.id, e.id));
      const upload = await presignUpload(tx, this.storage, t, u.id, "lease-import", `t/${t}/lease-imports/${id}/${f.name.replace(/[^\w.-]/g, "_").slice(0, 120)}`, f);
      await tenantScoped(tx, leaseImportBatches, t).insert({ id, code, fileName: f.name, sha256: f.sha256, size: f.size, status: "uploading", progress: 0, headers: [], mapping: (e.importMapping as Record<string, string>) ?? {}, templateVersion: TEMPLATE_VERSION, createdBy: u.id });
      await audit(tx, this.audit, "import.upload", "leases.import", id, { code, fileName: f.name });
      return { id: code, upload };
    });
  }

  complete(u: SessionUser, code: string, c: z.infer<typeof CompleteIn>) {
    need.prepare(u);
    const t = tid(u);
    return this.tx.run(async (tx) => {
      const b = await this.batch(tx, t, code, true);
      if (b.status !== "uploading") throw leaseInvalid("This upload is already complete.");
      const f = await completeUpload(tx, this.storage, t, "lease-import", c);
      if (!f.key.startsWith(`t/${t}/lease-imports/${b.id}/`)) throw leaseNotFound("Upload not found.");
      await tenantScoped(tx, leaseImportBatches, t).update({ status: "parsing", progress: 0 }, eq(leaseImportBatches.id, b.id));
      await this.outbox.add(tx, { type: "leases.import_validate", payload: { tenantId: t, batchId: b.id, stage: "parse", fileId: f.id, requestedBy: u.id } });
      return { ok: true as const };
    });
  }

  setMapping(u: SessionUser, code: string, mapping: Record<string, string>) {
    need.prepare(u);
    const t = tid(u);
    return this.tx.run(async (tx) => {
      const b = await this.batch(tx, t, code, true);
      if (!["mapping", "validated", "needs_fixing"].includes(b.status)) throw leaseInvalid("This import can't be remapped now.");
      const missing = COLUMNS.filter(([k, , req]) => req && !mapping[k]).map(([, label]) => label);
      if (missing.length) throw leaseInvalid(`Map the required column${missing.length > 1 ? "s" : ""}: ${missing.join(", ")}.`);
      const headers = b.headers as string[];
      if (Object.values(mapping).some((v) => v && !headers.includes(v))) throw leaseInvalid("Mapping refers to a column that isn't in the file.");
      await tenantScoped(tx, leaseImportBatches, t).update({ mapping, status: "validating", progress: 0, warningsAccepted: false, warningsAcceptedBy: null }, eq(leaseImportBatches.id, b.id));
      await tenantScoped(tx, leaseEntities, t).update({ importMapping: mapping });
      await this.outbox.add(tx, { type: "leases.import_validate", payload: { tenantId: t, batchId: b.id, stage: "validate", fileId: null, requestedBy: u.id } });
      await audit(tx, this.audit, "import.mapping", "leases.import", b.id, { code, mapping });
      return { ok: true as const };
    });
  }

  acceptWarnings(u: SessionUser, code: string) {
    need.prepare(u);
    const t = tid(u);
    return this.tx.run(async (tx) => {
      const b = await this.batch(tx, t, code, true);
      await tenantScoped(tx, leaseImportBatches, t).update({ warningsAccepted: true, warningsAcceptedBy: u.id }, eq(leaseImportBatches.id, b.id));
      await audit(tx, this.audit, "import.accept_warnings", "leases.import", b.id, { code });
      return { ok: true as const };
    });
  }

  commit(u: SessionUser, code: string) {
    need.admin(u);
    const t = tid(u);
    return this.tx.run(async (tx) => {
      const b = await this.batch(tx, t, code, true);
      if (b.status !== "validated") throw leaseInvalid("Validate the file first.");
      const [s] = await rows<{ warn: boolean; live: boolean }>(tx, sql`
        select bool_or(action <> 'skip' and issues @> '[{"severity":"warning"}]'::jsonb) as warn, bool_or(action <> 'skip') as live
        from ${leaseImportRows} where batch_id = ${b.id} and tenant_id = ${t}`);
      if (s?.warn && !b.warningsAccepted) throw leaseInvalid("Review and accept the warnings first.");
      if (!s?.live) throw leaseInvalid("No valid rows to import.");
      await tenantScoped(tx, leaseImportBatches, t).update({ status: "committing", progress: 0, committedBy: u.id }, eq(leaseImportBatches.id, b.id));
      await this.outbox.add(tx, { type: "leases.import_commit", payload: { tenantId: t, batchId: b.id, requestedBy: u.id } });
      await audit(tx, this.audit, "import.commit", "leases.import", b.id, { code });
      return { ok: true as const };
    });
  }

  retry(u: SessionUser, code: string) {
    need.admin(u);
    const t = tid(u);
    return this.tx.run(async (tx) => {
      const b = await this.batch(tx, t, code, true);
      const [f] = await tenantScoped(tx, leaseImportRows, t).select(and(eq(leaseImportRows.batchId, b.id), eq(leaseImportRows.outcome, "failed"))).limit(1);
      if (!f) throw leaseInvalid("Nothing failed.");
      await tenantScoped(tx, leaseImportBatches, t).update({ status: "committing", progress: 0, retryOnly: true }, eq(leaseImportBatches.id, b.id));
      await this.outbox.add(tx, { type: "leases.import_commit", payload: { tenantId: t, batchId: b.id, requestedBy: u.id } });
      await audit(tx, this.audit, "import.retry", "leases.import", b.id, { code });
      return { ok: true as const };
    });
  }

  cancel(u: SessionUser, code: string) {
    need.prepare(u);
    const t = tid(u);
    return this.tx.run(async (tx) => {
      const b = await this.batch(tx, t, code, true);
      if (b.status === "committed") throw leaseInvalid("Committed imports can't be cancelled.");
      await tenantScoped(tx, leaseImportBatches, t).update({ status: "cancelled" }, eq(leaseImportBatches.id, b.id));
      await audit(tx, this.audit, "import.cancel", "leases.import", b.id, { code });
      return { ok: true as const };
    });
  }

  /** Submit every created/updated draft that passed its checks to one reviewer (imports.submit_all). */
  submitAll(u: SessionUser, code: string, approverId: string) {
    need.prepare(u);
    const t = tid(u);
    if (approverId === u.id) throw leaseForbidden("You can't approve your own leases.");
    return this.tx.run(async (tx) => {
      if (!(await approverIds(tx, t)).has(approverId)) throw leaseInvalid("Choose a reviewer or administrator.");
      const b = await this.batch(tx, t, code);
      const rs = await tenantScoped(tx, leaseImportRows, t).select(and(eq(leaseImportRows.batchId, b.id), inArray(leaseImportRows.outcome, ["created", "updated"])));
      const ids = rs.map((r) => r.leaseId).filter((x): x is string => !!x);
      const vs = ids.length ? await tenantScoped(tx, leaseVersions, t).select(inArray(leaseVersions.leaseId, ids)) : [];
      const ls = new Set(ids.length ? (await tenantScoped(tx, leases, t).select(inArray(leases.id, ids))).map((l) => l.id) : []);
      let n = 0;
      const at = new Date();
      for (const id of ids) {
        const v = pendingOf(vs.filter((x) => x.leaseId === id));
        if (!v || v.status !== "draft" || !v.calcChecksOk || !ls.has(id)) continue; // discarded after the import, or not clean
        await tenantScoped(tx, leaseVersions, t).update({ status: "in_review", submittedBy: u.id, submittedAt: at, approverId }, eq(leaseVersions.id, v.id));
        await tenantScoped(tx, leases, t).update({ rev: sql`${leases.rev} + 1`, updatedAt: at } as never, eq(leases.id, id));
        n++;
      }
      await notify(tx, this.outbox, t, approverId, `${n} imported leases need review`, `From ${b.fileName}`, "/leases/inbox");
      await audit(tx, this.audit, "import.submit", "leases.import", b.id, { code, submitted: n, approverId });
      return { submitted: n };
    });
  }
}
