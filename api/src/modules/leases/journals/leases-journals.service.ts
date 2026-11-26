import { Injectable } from "@nestjs/common";
import { and, eq, ne, sql } from "drizzle-orm";
import { AuditService } from "@/core/db/audit";
import type { Tx } from "@/core/db/db";
import { tenantScoped } from "@/core/db/tenant";
import { TxService } from "@/core/db/tx";
import type { SessionUser } from "@/core/http/context";
import { StorageService } from "@/core/storage/storage.service";
import { leaseJournalBatches, leaseJournalLines, leases } from "@/db/schema";
import { ACCOUNT_LABELS, monthEnd } from "@/domain/leases";
import { audit, entityOf, inForceOn, iso, leaseConflict, leaseInvalid, leaseNotFound, need, putDownload, rows, setupVersions, tid, toCsv } from "../common";

type B = typeof leaseJournalBatches.$inferSelect;

@Injectable()
export class LeasesJournalsService {
  constructor(private readonly tx: TxService, private readonly audit: AuditService, private readonly storage: StorageService) {}

  private async byCode(tx: Tx, t: string, code: string, lock = false) {
    const q = tenantScoped(tx, leaseJournalBatches, t).select(eq(leaseJournalBatches.code, code));
    const [b] = lock ? await q.for("update") : await q;
    if (!b) throw leaseNotFound("Batch not found.");
    return b;
  }
  private async glAccounts(tx: Tx, t: string, period: string) {
    const gl = inForceOn(await setupVersions(tx, t, "gl"), monthEnd(period));
    return ((gl?.data as { accounts?: Record<string, string> })?.accounts) ?? {};
  }

  private async summaries(tx: Tx, t: string, bs: B[]) {
    const stats = new Map((await rows<{ batch_id: string; n: number; total: string }>(tx, sql`
      select batch_id, count(*)::int as n, sum(debit)::numeric(20,2)::text as total from ${leaseJournalLines} where tenant_id = ${t} group by batch_id`)).map((s) => [s.batch_id, s]));
    const codes = new Map(bs.map((b) => [b.id, b.code]));
    return bs.map((b) => ({
      id: b.id, code: b.code, period: b.period, type: b.type, status: b.status, lines: stats.get(b.id)?.n ?? 0, total: stats.get(b.id)?.total ?? "0.00", erpRef: b.erpRef,
      createdBy: b.createdBy, createdAt: iso(b.createdAt), approvedBy: b.approvedBy, approvedAt: iso(b.approvedAt), exportedAt: iso(b.exportedAt), postedBy: b.postedBy, postedAt: iso(b.postedAt),
      reversalOf: b.reversalOf ? (codes.get(b.reversalOf) ?? b.reversalOf) : null, reversedBy: b.reversedBy, idempotencyKey: b.idempotencyKey, sourceRevs: b.sourceChecksum,
    }));
  }

  list(u: SessionUser) {
    const t = tid(u);
    return this.tx.run(async (tx) => this.summaries(tx, t, await tenantScoped(tx, leaseJournalBatches, t).select().orderBy(sql`${leaseJournalBatches.createdAt} desc`)));
  }

  get(u: SessionUser, code: string) {
    const t = tid(u);
    return this.tx.run(async (tx) => {
      const b = await this.byCode(tx, t, code);
      const all = await tenantScoped(tx, leaseJournalBatches, t).select();
      const [s] = (await this.summaries(tx, t, all)).filter((x) => x.id === b.id);
      const gl = await this.glAccounts(tx, t, b.period);
      const accounts = await rows<{ account: string; debit: string; credit: string }>(tx, sql`
        select account, sum(debit)::numeric(20,2)::text as debit, sum(credit)::numeric(20,2)::text as credit from ${leaseJournalLines}
        where batch_id = ${b.id} and tenant_id = ${t} group by account order by account`);
      const lines = await rows<{ lease_id: string; code: string | null; account: string; kind: string; debit: string; credit: string; catch_up: boolean }>(tx, sql`
        select j.lease_id, l.code, j.account, j.kind, j.debit::text as debit, j.credit::text as credit, j.catch_up from ${leaseJournalLines} j
        left join ${leases} l on l.id = j.lease_id where j.batch_id = ${b.id} and j.tenant_id = ${t} order by j.id`);
      return {
        ...s, accounts: accounts.map((a) => ({ ...a, glAccount: gl[a.account] ?? "", label: ACCOUNT_LABELS[a.account] ?? a.account })),
        lineItems: lines.map((l) => ({ leaseId: l.lease_id, leaseCode: l.code ?? l.lease_id, account: l.account, glAccount: gl[l.account] ?? "", kind: l.kind, debit: l.debit, credit: l.credit, catchUp: l.catch_up })),
      };
    });
  }

  /** ERP CSV (close.export_batch columns); first export moves approved → exported. */
  export(u: SessionUser, code: string) {
    const t = tid(u);
    return this.tx.run(async (tx) => {
      const b = await this.byCode(tx, t, code, true);
      if (b.status === "draft") throw leaseInvalid("Approve the batch before exporting.");
      await tenantScoped(tx, leaseJournalBatches, t).update({ exportedAt: new Date(), ...(b.status === "approved" && { status: "exported" }) }, eq(leaseJournalBatches.id, b.id));
      const gl = await this.glAccounts(tx, t, b.period), ent = (await entityOf(tx, t))!;
      const lines = await rows<{ lease_id: string; code: string | null; name: string | null; account: string; kind: string; debit: string; credit: string; catch_up: boolean }>(tx, sql`
        select j.lease_id, l.code, l.name, j.account, j.kind, j.debit::numeric(20,2)::text as debit, j.credit::numeric(20,2)::text as credit, j.catch_up from ${leaseJournalLines} j
        left join ${leases} l on l.id = j.lease_id where j.batch_id = ${b.id} and j.tenant_id = ${t} order by j.id`);
      const csv = toCsv([
        ["batch_id", "period", "posting_date", "lease_code", "entity", "account", "gl_account", "debit", "credit", "currency", "narration", "catch_up", "idempotency_key"],
        ...lines.map((l) => [b.code, b.period, monthEnd(b.period), l.code ?? l.lease_id, ent.name, ACCOUNT_LABELS[l.account] ?? l.account, gl[l.account] ?? "", l.debit, l.credit, ent.currency,
          `${l.name ?? ""}: ${l.kind}`, l.catch_up ? "Y" : "", `${b.idempotencyKey}:${l.lease_id}:${l.account}:${l.kind}`]),
      ]);
      const out = await putDownload(tx, this.storage, t, u.id, "lease-exports", `${b.code}.csv`, csv);
      await audit(tx, this.audit, "journal.export", "leases.batch", b.id, { code: b.code });
      return out;
    });
  }

  /** Record the ERP document reference. Idempotent for the same reference; never posts twice. */
  post(u: SessionUser, code: string, erpRef: string) {
    need.post(u);
    const t = tid(u), ref = erpRef.trim();
    if (!ref) throw leaseInvalid("Enter the ERP document reference.", "erpRef");
    return this.tx.run(async (tx) => {
      const b = await this.byCode(tx, t, code, true);
      if (b.status === "posted") {
        if (b.erpRef === ref) return { ok: true as const };
        throw leaseConflict(`Already posted as ${b.erpRef}. It won't be posted twice.`);
      }
      if (!["exported", "approved"].includes(b.status)) throw leaseInvalid("Approve and export the batch first.");
      const [used] = await tenantScoped(tx, leaseJournalBatches, t).select(and(eq(leaseJournalBatches.erpRef, ref), ne(leaseJournalBatches.id, b.id)));
      if (used) throw leaseConflict("That ERP reference is already used by another batch.");
      await tenantScoped(tx, leaseJournalBatches, t).update({ status: "posted", erpRef: ref, postedAt: new Date(), postedBy: u.id }, eq(leaseJournalBatches.id, b.id));
      await audit(tx, this.audit, "journal.post", "leases.batch", b.id, { code: b.code, erpRef: ref });
      return { ok: true as const };
    });
  }
}
