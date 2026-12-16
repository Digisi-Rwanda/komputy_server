import { createHash } from "node:crypto";
import { Injectable } from "@nestjs/common";
import { and, asc, eq, isNull, lt, ne, sql } from "drizzle-orm";
import { AuditService } from "@/core/db/audit";
import type { Tx } from "@/core/db/db";
import { newId } from "@/core/db/ids";
import { OutboxService } from "@/core/db/outbox";
import { tenantScoped } from "@/core/db/tenant";
import { TxService } from "@/core/db/tx";
import type { SessionUser } from "@/core/http/context";
import { leaseActualPayments, leaseBooks, leaseCloseRuns, leaseCounterparties, leaseEntities, leaseJournalBatches, leaseJournalLines, leasePeriods, leasePostedBalances, leases, leaseSetupVersions, leaseVersions } from "@/db/schema";
import { ACCOUNT_LABELS, allStepsDoneExceptPost, completeStepState, initialSteps, isIsoDate, monthEnd, monthKeys, nextMonthKey, runDecision, sourceChecksumText, STEPS, type RunState, type Step } from "@/domain/leases";
import { audit, entityOf, inForceOn, iso, leaseForbidden, leaseInvalid, leaseNotFound, need, notify, parseCsv, rows, setupVersions, tid } from "../common";

type CloseRow = typeof leaseCloseRuns.$inferSelect;
/** A CTE body: each currency's average rate for the month (cur, avg), from fx setup rates. */
const averages = (rates: unknown[], period: string) =>
  sql`select upper(x->>'currency') as cur, (x->>'average')::numeric as avg from jsonb_array_elements(${JSON.stringify(rates)}::jsonb) x where x->>'month' = ${period}`;
/** Journal lines written when a batch is approved, from the bank payments; the books never hold them. */
const APPROVAL_KINDS = ["fx_paid", "variable"] as const;
const pl = (n: number, one: string, many: string) => (n > 1 ? many : one);

/**
 * What a journal batch was generated from: each lease's approved chain, its journals as stored (a rebuild after an
 * engine fix or a framework change keeps the chain but changes these) and the approved exchange-rate versions. Same
 * bytes as Python json.dumps({"books": [[lease_id, chain_checksum, journals_checksum], ...], "fx": [id, ...]},
 * sort_keys=True), so the worker's batch checksum compares equal.
 */
export async function sourceChecksum(tx: Tx, t: string) {
  const bs = await tenantScoped(tx, leaseBooks, t).select().orderBy(asc(leaseBooks.leaseId));
  const fx = (await tenantScoped(tx, leaseSetupVersions, t).select(and(eq(leaseSetupVersions.kind, "fx"), eq(leaseSetupVersions.status, "approved"))).orderBy(asc(leaseSetupVersions.version))).map((v) => v.id);
  return createHash("sha256").update(sourceChecksumText(bs.map((b) => [b.leaseId, b.chainChecksum, b.journalsChecksum]), fx)).digest("hex");
}

@Injectable()
export class LeasesCloseService {
  constructor(private readonly tx: TxService, private readonly outbox: OutboxService, private readonly audit: AuditService) {}

  private async period(tx: Tx, t: string, key: string, lock = false) {
    const q = tenantScoped(tx, leasePeriods, t).select(eq(leasePeriods.key, key));
    const [p] = lock ? await q.for("update") : await q;
    if (!p) throw leaseNotFound("Period not open.");
    return p;
  }
  private async close(tx: Tx, t: string, key: string) {
    const [c] = await tenantScoped(tx, leaseCloseRuns, t).select(eq(leaseCloseRuns.period, key));
    return c ?? null;
  }
  private async batch(tx: Tx, t: string, id: string | null) {
    if (!id) return null;
    const [b] = await tenantScoped(tx, leaseJournalBatches, t).select(eq(leaseJournalBatches.id, id));
    return b ?? null;
  }
  private setSteps = (tx: Tx, t: string, c: CloseRow, steps: Step[]) => tenantScoped(tx, leaseCloseRuns, t).update({ steps }, eq(leaseCloseRuns.id, c.id));

  periods(u: SessionUser) {
    const t = tid(u);
    return this.tx.run(async (tx) => {
      const ps = await tenantScoped(tx, leasePeriods, t).select().orderBy(asc(leasePeriods.key));
      const cs = await tenantScoped(tx, leaseCloseRuns, t).select();
      const bs = new Map((await tenantScoped(tx, leaseJournalBatches, t).select()).map((b) => [b.id, b.code]));
      return ps.map((p) => {
        const c = cs.find((x) => x.period === p.key);
        return { key: p.key, status: p.status, lockedBy: p.lockedBy, lockedAt: iso(p.lockedAt), reopenLog: p.reopenLog, closeStarted: !!c, batchCode: c?.batchId ? (bs.get(c.batchId) ?? null) : null };
      });
    });
  }

  /** Close page: steps, payments, issues per open step, reconciliations (close.py issues endpoint + ser_close). */
  get(u: SessionUser, key: string) {
    const t = tid(u);
    return this.tx.run(async (tx) => {
      const p = await this.period(tx, t, key);
      const c = await this.close(tx, t, key);
      const b = await this.batch(tx, t, c?.batchId ?? null);
      const home = (await entityOf(tx, t))?.currency ?? "";
      const pays = c ? await rows<Record<string, string | null>>(tx, sql`
        select p.id, p.date::text as date, p.vendor, p.amount::text as amount, p.reference, p.lease_id, l.code as lease_code, p.expected::text as expected, p.currency, p.expected_functional::text as expected_functional, p.paid_in, p.match, p.resolution, p.resolution_note, p.resolved_by
        from ${leaseActualPayments} p left join ${leases} l on l.id = p.lease_id where p.close_id = ${c.id} and p.tenant_id = ${t} order by p.date`) : [];
      const steps = (c?.steps as Step[]) ?? initialSteps();
      const issues: Record<string, { errors: string[]; warnings: string[] }> = {};
      // a locked month reconciled before it could be locked; recomputing it now would add its own lines, already in the
      // posted balances, a second time (and those of any later month), so it shows no live checks
      const live = p.status !== "locked";
      if (c) for (const s of steps) issues[s.id] = s.status === "locked" || !live ? { errors: [], warnings: [] } : await this.stepIssues(tx, t, c, s.id);
      return {
        period: key, periodStatus: p.status, started: !!c, startedBy: c?.startedBy ?? null, startedAt: iso(c?.startedAt), steps, batchId: b?.id ?? null, batchCode: b?.code ?? null, batchStatus: b?.status ?? null,
        payments: pays.map((x) => ({ id: x.id!, date: x.date!, vendor: x.vendor!, amount: x.amount!, reference: x.reference!, leaseId: x.lease_id, leaseCode: x.lease_code, expected: x.expected, currency: x.currency, expectedFunctional: x.expected_functional, paidIn: x.paid_in, match: x.match!, resolution: x.resolution, resolutionNote: x.resolution_note, resolvedBy: x.resolved_by })),
        // in the functional currency: a payment in a lease currency at the rate its expected amount was translated at, any
        // other bank line in another currency at the month's average rate
        paymentsTotal: c ? (await rows<{ s: string }>(tx, sql`
          with r as (${averages(await this.fxRates(tx, t, c.period), c.period)})
          select round(coalesce(sum(case when currency is not null and paid_in = currency and expected_functional is not null and expected <> 0
                                       then amount * expected_functional / expected
                                     when ${home} <> '' and coalesce(paid_in, '') not in ('', ${home}) then amount * (select avg from r where r.cur = upper(paid_in))
                                     else amount end), 0), 2)::text as s
          from ${leaseActualPayments} where close_id = ${c.id} and tenant_id = ${t}`))[0].s : "0",
        paymentsFx: c ? (await rows<{ s: string }>(tx, sql`
          select coalesce(sum(p.amount - p.expected_functional), 0)::numeric(20,2)::text as s from ${leaseActualPayments} p
          where p.close_id = ${c.id} and p.tenant_id = ${t} and p.match = 'matched' and p.currency is not null and p.expected_functional is not null
            and p.paid_in = (select currency from ${leaseEntities} where tenant_id = ${t} limit 1) and p.currency <> p.paid_in`))[0].s : "0.00",
        paymentsVariable: c ? (await this.variableRent(tx, t, c)).reduce((s, v) => s + Number(v.amount ?? 0), 0).toFixed(2) : "0.00",
        issues, reconciliations: c && live ? await this.reconciliations(tx, t, c) : [], sourceChecksum: await sourceChecksum(tx, t),
      };
    });
  }

  start(u: SessionUser, key: string) {
    need.prepare(u);
    const t = tid(u);
    return this.tx.run(async (tx) => {
      const p = await this.period(tx, t, key, true);
      if (p.status === "locked") throw leaseInvalid("This period is locked.");
      if (await this.close(tx, t, key)) return { ok: true as const };
      const [prev] = await tenantScoped(tx, leasePeriods, t).select(and(lt(leasePeriods.key, key), ne(leasePeriods.status, "locked"))).limit(1);
      if (prev) throw leaseInvalid("Close the previous period first.");
      await tenantScoped(tx, leasePeriods, t).update({ status: "closing" }, eq(leasePeriods.id, p.id));
      await tenantScoped(tx, leaseCloseRuns, t).insert({ id: newId(), period: key, startedBy: u.id, steps: initialSteps() });
      await audit(tx, this.audit, "close.start", "leases.close", key);
      return { ok: true as const };
    });
  }

  /**
   * "Run month-end": start the month if needed, complete every step whose checks pass, queue the journals, and stop at
   * the first thing that needs a person. Each automatic completion is audited as "Checked automatically".
   */
  run(u: SessionUser, key: string) {
    need.prepare(u);
    const t = tid(u);
    return this.tx.run(async (tx) => {
      const out = (state: RunState, step: string | null, completed: string[], is?: { errors: string[]; warnings: string[] }) =>
        ({ state, step, errors: is?.errors ?? [], warnings: is?.warnings ?? [], completed });
      const p = await this.period(tx, t, key, true);
      if (p.status === "locked") return out("locked", null, []);
      let c = await this.close(tx, t, key);
      if (!c) {
        const [prev] = await tenantScoped(tx, leasePeriods, t).select(and(lt(leasePeriods.key, key), ne(leasePeriods.status, "locked"))).limit(1);
        if (prev) return out("blocked", "start", [], { errors: [`Close ${prev.key} first.`], warnings: [] });
        await tenantScoped(tx, leasePeriods, t).update({ status: "closing" }, eq(leasePeriods.id, p.id));
        await tenantScoped(tx, leaseCloseRuns, t).insert({ id: newId(), period: key, startedBy: u.id, steps: initialSteps() });
        await audit(tx, this.audit, "close.start", "leases.close", key);
        c = (await this.close(tx, t, key))!;
      }
      let steps = c.steps as Step[];
      const completed: string[] = [];
      const save = async () => { if (completed.length) await this.setSteps(tx, t, c!, steps); };
      for (const sid of STEPS) {
        const s = steps.find((x) => x.id === sid)!;
        let stale = false, is: { errors: string[]; warnings: string[] } | null = null;
        if (sid === "generate") {
          const b = await this.batch(tx, t, c.batchId);
          stale = !b || (b.status === "draft" && b.sourceChecksum !== (await sourceChecksum(tx, t)));
          if (b && b.status !== "draft") stale = false; // an approved batch is regenerated only after reopening
        } else if (s.status !== "done" && s.status !== "warning") is = await this.stepIssues(tx, t, c, sid);
        const d = runDecision(sid, s.status, is, stale);
        if (d === "skip") continue;
        if (d === "complete") {
          steps = completeStepState(steps, sid, u.id, new Date().toISOString(), "Checked automatically", false);
          completed.push(sid);
          await audit(tx, this.audit, `close.${sid}`, "leases.close", key, undefined, "Checked automatically");
          continue;
        }
        await save();
        if (d === "generate") {
          await this.outbox.add(tx, { type: "leases.generate_journals", payload: { tenantId: t, closeRunId: c.id, requestedBy: u.id } });
          await audit(tx, this.audit, "close.generate", "leases.close", key);
          return out("generating", sid, completed);
        }
        if (d === "approval" && completed.includes("reconcile"))
          await notify(tx, this.outbox, t, "*reviewer", `Journals for ${key} are ready to approve`, "Month-end reached approval: every automatic check passed.", "/leases/close");
        return out(d, sid, completed, is ?? undefined);
      }
      await save();
      return out("lock", null, completed);
    });
  }

  private async stepIssues(tx: Tx, t: string, c: CloseRow, sid: string) {
    const errors: string[] = [], warnings: string[] = [];
    const end = monthEnd(c.period);
    const pendingVs = () => tenantScoped(tx, leaseVersions, t).select(sql`${leaseVersions.status} in ('draft', 'returned', 'in_review')`);
    if (sid === "cutoff") {
      const n = (await pendingVs()).filter((v) => v.event === "initial" && (String((v.terms as Record<string, string>).commencementDate || "") || "9999") <= end).length;
      if (n) warnings.push(`${n} ${pl(n, "lease", "leases")} commencing by ${end} ${pl(n, "is", "are")} not approved and won't be included.`);
    } else if (sid === "rates") {
      if (!inForceOn(await setupVersions(tx, t, "policies"), end)) errors.push("No approved accounting policy is in force.");
      if (!inForceOn(await setupVersions(tx, t, "curves"), end)) errors.push("No approved discount rate curve is in force.");
      // IAS 21: a lease in another currency is translated every month from its start, so every month needs its rates.
      const ent = await entityOf(tx, t);
      const foreign = ent ? await rows<{ currency: string; first: string }>(tx, sql`
        select l.currency, min(j->>'month') as first from ${leaseBooks} b join ${leases} l on l.id = b.lease_id
        cross join lateral jsonb_array_elements(b.journals) j where b.tenant_id = ${t} and l.currency <> ${ent.currency} group by l.currency`) : [];
      if (foreign.length) {
        const fx = inForceOn(await setupVersions(tx, t, "fx"), end);
        const have = new Set(((fx?.data as { rates?: { currency: string; month: string }[] } | undefined)?.rates ?? []).map((r) => `${r.currency}|${r.month}`));
        for (const f of foreign) {
          const missing = monthKeys(f.first, c.period).filter((m) => !have.has(`${f.currency}|${m}`));
          if (missing.length) errors.push(`No ${f.currency} exchange rate for ${missing.slice(0, 3).join(", ")}${missing.length > 3 ? ` and ${missing.length - 3} more ${pl(missing.length - 3, "month", "months")}` : ""}. Add ${pl(missing.length, "it", "them")} in Settings under exchange rates.`);
        }
      }
    } else if (sid === "events") {
      const n = (await pendingVs()).filter((v) => v.event !== "initial" && v.effectiveDate && String(v.effectiveDate) <= end).length;
      if (n) warnings.push(`${n} ${pl(n, "change", "changes")} effective this period ${pl(n, "is", "are")} still pending and will post as catch ups next period.`);
    } else if (sid === "generate") {
      const b = await this.batch(tx, t, c.batchId);
      if (!b) errors.push("Generate the journal batch.");
      else if (b.status === "draft" && b.sourceChecksum !== (await sourceChecksum(tx, t))) errors.push("Leases or exchange rates changed after the batch was generated. Regenerate it.");
    } else if (sid === "matching") {
      const n = (await tenantScoped(tx, leaseActualPayments, t).select(and(eq(leaseActualPayments.closeId, c.id), ne(leaseActualPayments.match, "matched"), isNull(leaseActualPayments.resolution)))).length;
      if (n) errors.push(`${n} ${pl(n, "payment", "payments")} still need${n > 1 ? "" : "s"} a resolution.`);
    } else if (sid === "reconcile") {
      for (const r of await this.reconciliations(tx, t, c)) if (!r.ok) errors.push(`${r.label} doesn't reconcile (difference ${r.diff}).`);
      const gl = inForceOn(await setupVersions(tx, t, "gl"), end);
      const mapping = ((gl?.data as { accounts?: Record<string, string> })?.accounts) ?? {};
      const unmapped = Object.values(mapping).filter((v) => !v).length;
      // an account the batch uses but the mapping doesn't list (an exchange difference, a sale and leaseback) would reach
      // the GL file with no account code: name it, so it is mapped before anything is posted
      const used = c.batchId ? await rows<{ account: string }>(tx, sql`select distinct account from ${leaseJournalLines} where batch_id = ${c.batchId} and tenant_id = ${t}`) : [];
      const missing = used.map((r) => r.account).filter((a) => !String(mapping[a] ?? "").trim()).sort();
      if (!gl) errors.push("No approved GL mapping is in force.");
      else if (missing.length) errors.push(`${missing.length} account${missing.length > 1 ? "s" : ""} in this batch ${missing.length > 1 ? "have" : "has"} no GL account: ${missing.map((a) => ACCOUNT_LABELS[a] ?? a).join(", ")}. Map ${missing.length > 1 ? "them" : "it"} in Settings under GL accounts.`);
      else if (unmapped) errors.push(`${unmapped} GL account${unmapped > 1 ? "s are" : " is"} not mapped.`);
    } else if (sid === "post") {
      const b = await this.batch(tx, t, c.batchId);
      if (!b || b.status !== "posted") errors.push("Post the batch and record the ERP reference.");
    }
    return { errors, warnings };
  }

  /** Subledger vs GL (posted balances + this batch). All sums in Postgres numeric (close.reconciliations). */
  private async reconciliations(tx: Tx, t: string, c: CloseRow) {
    const end = monthEnd(c.period), bid = c.batchId ?? "";
    const [r] = await rows<{ lb: string; lg: string; ld: string; lok: boolean; rb: string; rg: string; rd: string; rok: boolean; dr: string; cr: string; bd: string; bok: boolean }>(tx, sql`
      with books0 as (
        select coalesce(sum((x.r->>'liabClosing')::numeric), 0) as lb, coalesce(sum((x.r->>'rouClosing')::numeric), 0) as rb
        from ${leaseBooks} b join ${leases} l on l.id = b.lease_id
        cross join lateral (select e.r from jsonb_array_elements(b.rows) with ordinality e(r, i) where e.r->>'periodEnd' <= ${end} order by e.i desc limit 1) x
        where b.tenant_id = ${t} and l.currency = (select currency from ${leaseEntities} where tenant_id = ${t} limit 1)),
      fxb as (
        select coalesce(sum((kv.v->>'liab')::numeric), 0) as fl, coalesce(sum((kv.v->>'rou')::numeric), 0) as fr
        from ${leaseJournalBatches} jb cross join lateral jsonb_each(jb.fx_balances) kv(k, v) where jb.id = ${bid} and jb.tenant_id = ${t}),
      books as (select lb + fl as lb, rb + fr as rb from books0, fxb),
      posted as (
        select coalesce(sum(amount) filter (where account = 'lease_liability'), 0) as pl, coalesce(sum(amount) filter (where account in ('rou_cost', 'rou_accdep')), 0) as pr
        from ${leasePostedBalances} where tenant_id = ${t}),
      lines as (
        select coalesce(sum(debit - credit) filter (where account = 'lease_liability'), 0) as ll, coalesce(sum(debit - credit) filter (where account in ('rou_cost', 'rou_accdep')), 0) as lr,
               coalesce(sum(debit), 0) as dr, coalesce(sum(credit), 0) as cr
        from ${leaseJournalLines} where batch_id = ${bid} and tenant_id = ${t}),
      v as (select lb, -(pl + ll) as lg, rb, pr + lr as rg, dr, cr from books, posted, lines)
      select lb::numeric(20,2)::text as lb, lg::numeric(20,2)::text as lg, (lb - lg)::numeric(20,2)::text as ld, abs(lb - lg) < 0.01 as lok,
             rb::numeric(20,2)::text as rb, rg::numeric(20,2)::text as rg, (rb - rg)::numeric(20,2)::text as rd, abs(rb - rg) < 0.01 as rok,
             dr::numeric(20,2)::text as dr, cr::numeric(20,2)::text as cr, (dr - cr)::numeric(20,2)::text as bd, (${bid} <> '' and dr = cr) as bok
      from v`);
    return [
      { id: "liab", label: "Lease liability: subledger vs GL", books: r.lb, gl: r.lg, ok: r.lok, diff: r.ld },
      { id: "rou", label: "ROU asset (net): subledger vs GL", books: r.rb, gl: r.rg, ok: r.rok, diff: r.rd },
      { id: "bal", label: "Batch debits = credits", books: r.dr, gl: r.cr, ok: r.bok, diff: r.bd },
    ];
  }

  completeStep(u: SessionUser, key: string, sid: string, note: string, acceptWarning: boolean) {
    need.prepare(u);
    if (!(STEPS as readonly string[]).includes(sid) || sid === "generate" || sid === "post") throw leaseInvalid("Use the dedicated action for this step.");
    const t = tid(u);
    return this.tx.run(async (tx) => {
      await this.period(tx, t, key, true);
      const c = await this.close(tx, t, key);
      if (!c) throw leaseInvalid("Start the close first.");
      const steps = c.steps as Step[];
      if (steps.find((s) => s.id === sid)?.status === "locked") throw leaseInvalid("Finish the previous step first.");
      const is = await this.stepIssues(tx, t, c, sid);
      if (is.errors.length) throw leaseInvalid(is.errors[0]);
      if (is.warnings.length && !acceptWarning) throw leaseInvalid(is.warnings[0]);
      if (is.warnings.length && !note.trim()) throw leaseInvalid("Give a reason for accepting the warning.", "note");
      if (sid === "approve") {
        need.review(u);
        const b = await this.batch(tx, t, c.batchId);
        if (!b) throw leaseInvalid("Generate the journal batch first.");
        if (b.createdBy === u.id) throw leaseForbidden("You generated this batch, so someone else must approve it.");
        await this.addPaidFx(tx, t, c.id, b.id);
        await this.addVariable(tx, t, c, b.id);
        await tenantScoped(tx, leaseJournalBatches, t).update({ status: "approved", approvedBy: u.id, approvedAt: new Date() }, eq(leaseJournalBatches.id, b.id));
      }
      await this.setSteps(tx, t, c, completeStepState(steps, sid, u.id, new Date().toISOString(), note, is.warnings.length > 0));
      await audit(tx, this.audit, `close.${sid}`, "leases.close", key, undefined, note || undefined);
      return { ok: true as const };
    });
  }

  /** Preconditions here; leases.generate_journals (Python) replaces the draft batch, writes lines + expected payments and advances the steps. */
  generate(u: SessionUser, key: string) {
    need.prepare(u);
    const t = tid(u);
    return this.tx.run(async (tx) => {
      await this.period(tx, t, key, true);
      const c = await this.close(tx, t, key);
      if (!c) throw leaseInvalid("Start the close first.");
      if ((c.steps as Step[]).find((s) => s.id === "generate")?.status === "locked") throw leaseInvalid("Finish the earlier steps first.");
      const old = await this.batch(tx, t, c.batchId);
      if (old && old.status !== "draft") throw leaseInvalid("The batch is already approved. Reopen it to regenerate.");
      await this.outbox.add(tx, { type: "leases.generate_journals", payload: { tenantId: t, closeRunId: c.id, requestedBy: u.id } });
      await audit(tx, this.audit, "close.generate", "leases.close", key);
      return { queued: true as const };
    });
  }

  /**
   * AP/bank lines (date, vendor, amount, reference, optional currency): auto-match vendor ±10 days; amount compare in Postgres.
   * Lines that match an amount go first, over the whole file; then any other line takes the landlord's open payment nearest
   * in amount, as "different". A landlord may have several leases, so the first open payment isn't always the right one.
   * Re-uploads are idempotent by reference. A lease in another currency matches its own currency exactly, or the functional
   * currency within FX_TOLERANCE of the amount at the month's average rate (the bank's rate on the day differs).
   */
  uploadPayments(u: SessionUser, key: string, csv: string) {
    need.prepare(u);
    const t = tid(u);
    const all = parseCsv(csv);
    const head = (all[0] ?? []).map((h) => h.trim().toLowerCase());
    for (const col of ["date", "vendor", "amount", "reference"]) if (!head.includes(col)) throw leaseInvalid(`The payments file needs a '${col}' column.`);
    const FX_TOLERANCE = "0.02";
    const recs = all.slice(1).map((r) => Object.fromEntries(head.map((h, i) => [h, (r[i] ?? "").trim()])));
    return this.tx.run(async (tx) => {
      const c = await this.close(tx, t, key);
      if (!c) throw leaseInvalid("Start the close first.");
      const seen = new Set((await tenantScoped(tx, leaseActualPayments, t).select(eq(leaseActualPayments.closeId, c.id))).map((p) => p.reference));
      const home = (await entityOf(tx, t))?.currency ?? "";
      let matched = 0, added = 0;
      const lines: { r: Record<string, string>; ref: string; amt: string; cur: string }[] = [];
      for (const r of recs) {
        const ref = r.reference;
        if (!ref || seen.has(ref)) continue;
        if (!isIsoDate(r.date)) throw leaseInvalid(`Payment ${ref}: date must be YYYY-MM-DD.`);
        const amt = r.amount.replace(/,/g, "").trim() || "0";
        if (!/^-?\d+(\.\d+)?$/.test(amt)) throw leaseInvalid(`Payment ${ref}: “${r.amount}” isn't a number.`);
        const cur = (r.currency ?? "").toUpperCase();
        if (cur && !/^[A-Z]{3}$/.test(cur)) throw leaseInvalid(`Payment ${ref}: “${r.currency}” isn't a three-letter currency code.`);
        seen.add(ref);
        lines.push({ r, ref, amt, cur });
      }
      const take = async ({ r, ref, amt, cur }: (typeof lines)[number], exact: boolean) =>
        // own: the lease's own currency (the functional one for a domestic lease); fn: the functional currency for a foreign lease
        (await rows<{ id: string }>(tx, sql`
          with p as (select id, date, expected, expected_functional, coalesce(currency, ${home}) as own from ${leaseActualPayments}
                     where close_id = ${c.id} and tenant_id = ${t} and match = 'late'
                       and lower(vendor) = lower(${r.vendor}) and abs(date - ${r.date}::date) <= 10),
          k0 as (select id, date, least(abs(${amt}::numeric - coalesce(expected, 0)), abs(${amt}::numeric - expected_functional)) as off,
                  (${cur} = '' or ${cur} = own) and abs(${amt}::numeric - coalesce(expected, 0)) < 0.01 as own_ok,
                  expected_functional is not null and (${cur} = '' or ${cur} = ${home})
                    and abs(${amt}::numeric - expected_functional) <= abs(expected_functional) * ${FX_TOLERANCE}::numeric as fn_ok,
                  case when ${cur} <> '' then ${cur}
                       when expected_functional is null then own
                       when abs(${amt}::numeric - coalesce(expected, 0)) <= abs(${amt}::numeric - expected_functional) then own
                       else ${home} end as paid_in
                from p),
          k as (select * from k0 where ${exact} = false or own_ok or coalesce(fn_ok, false) order by off, date, id limit 1)
          update ${leaseActualPayments} a set amount = ${amt}::numeric, reference = ${ref}, date = ${r.date}::date,
            paid_in = case when k.own_ok then k.paid_in when k.fn_ok then ${home} else k.paid_in end,
            match = case when k.own_ok or k.fn_ok then 'matched' else 'different' end
          from k where a.id = k.id
          returning a.id`)).length > 0;
      const rest: typeof lines = [];
      for (const l of lines) if (await take(l, true)) matched++; else rest.push(l);
      for (const l of rest) {
        const { r, ref, amt, cur } = l;
        if (await take(l, false)) matched++;
        else {
          await tenantScoped(tx, leaseActualPayments, t).insert({ id: newId(), closeId: c.id, date: r.date, vendor: r.vendor, amount: amt, reference: ref, match: "unmatched", paidIn: cur || home || null });
          added++;
        }
      }
      await audit(tx, this.audit, "close.payments", "leases.close", key, { matched, unmatched: added });
      return { matched, unmatched: added };
    });
  }

  /** No AP feed: every still-open scheduled payment was paid as scheduled. */
  confirmScheduled(u: SessionUser, key: string, note: string) {
    need.prepare(u);
    const t = tid(u);
    return this.tx.run(async (tx) => {
      const c = await this.close(tx, t, key);
      if (!c) throw leaseInvalid("Start the close first.");
      const done = await rows<{ id: string }>(tx, sql`
        update ${leaseActualPayments} set amount = coalesce(expected, amount), paid_in = currency, match = 'matched', resolution_note = ${note || "Confirmed paid as scheduled"}, resolved_by = ${u.id}
        where close_id = ${c.id} and tenant_id = ${t} and match = 'late' and resolution is null returning id`);
      await audit(tx, this.audit, "close.confirm_scheduled", "leases.close", key, { payments: done.length });
      return { confirmed: done.length };
    });
  }

  resolvePayment(u: SessionUser, key: string, pid: string, resolution: string, note: string, leaseId?: string) {
    need.prepare(u);
    const t = tid(u);
    if (!note.trim() && resolution !== "accepted") throw leaseInvalid("Add a short note.", "note");
    return this.tx.run(async (tx) => {
      const c = await this.close(tx, t, key);
      const [p] = c ? await tenantScoped(tx, leaseActualPayments, t).select(and(eq(leaseActualPayments.closeId, c.id), eq(leaseActualPayments.id, pid))) : [];
      if (!p || !c) throw leaseNotFound("Payment not found.");
      const b = await this.batch(tx, t, c.batchId);
      if (b && b.status !== "draft") throw leaseInvalid("The journals for this month are approved. Reopen the month to change how a payment is resolved.");
      let lid = p.leaseId;
      if (resolution === "variable") {
        if (p.leaseId && leaseId && leaseId !== p.leaseId) throw leaseInvalid("This payment is matched to another lease.", "leaseId");
        lid = p.leaseId ?? leaseId ?? null;
        if (!lid) {
          // a bank line that matched no scheduled payment: the lease whose landlord it was paid to, when there is only one
          const by = await rows<{ id: string }>(tx, sql`
            select l.id from ${leases} l join ${leaseCounterparties} cp on cp.id = l.counterparty_id
            where l.tenant_id = ${t} and lower(trim(cp.name)) = lower(trim(${p.vendor}))`);
          if (by.length === 1) lid = by[0].id;
        }
        if (!lid) throw leaseInvalid("Pick the lease this variable rent is for.", "leaseId");
        const [books] = await tenantScoped(tx, leaseBooks, t).select(eq(leaseBooks.leaseId, lid));
        if (!books) throw leaseInvalid("That lease has no approved version yet.", "leaseId");
        const home = (await entityOf(tx, t))?.currency ?? "";
        const base = p.expected == null ? "0" : p.currency && p.currency !== home && p.paidIn === home ? (p.expectedFunctional ?? "0") : p.expected;
        if (!(Number(p.amount) - Number(base) >= 0.01))
          throw leaseInvalid("Variable rent is the part of a payment above the scheduled rent, and this payment isn't above it. Use Accrue the difference instead.");
      }
      await tenantScoped(tx, leaseActualPayments, t).update({ resolution, resolutionNote: note, resolvedBy: u.id, leaseId: lid }, eq(leaseActualPayments.id, p.id));
      await audit(tx, this.audit, "close.payment", "leases.close", key, { reference: p.reference, resolution }, note || undefined);
      return { ok: true as const };
    });
  }

  /**
   * IAS 21.28: rent for a lease in another currency is in the batch at the month's average rate; when the bank paid it in
   * the functional currency, the difference to what was paid is a realised exchange difference. One balanced pair per
   * matched payment (cash against fx_gain_loss), written when the batch is approved, replacing any from an earlier approval.
   */
  private async addPaidFx(tx: Tx, t: string, closeId: string, batchId: string) {
    const home = (await entityOf(tx, t))?.currency ?? "";
    await tx.execute(sql`delete from ${leaseJournalLines} where batch_id = ${batchId} and tenant_id = ${t} and kind = 'fx_paid'`);
    if (!home) return;
    await tx.execute(sql`
      with d as (select lease_id, amount - expected_functional as diff from ${leaseActualPayments}
                 where close_id = ${closeId} and tenant_id = ${t} and match = 'matched' and lease_id is not null and currency is not null
                   and currency <> ${home} and paid_in = ${home} and expected_functional is not null and amount <> expected_functional)
      insert into ${leaseJournalLines} (tenant_id, batch_id, lease_id, account, kind, debit, credit, catch_up)
      select ${t}, ${batchId}, lease_id, x.account, 'fx_paid', x.debit, x.credit, false
      from d cross join lateral (values
        ('fx_gain_loss', greatest(diff, 0), greatest(-diff, 0)),
        ('cash_payable', greatest(-diff, 0), greatest(diff, 0))) x(account, debit, credit)`);
  }

  /**
   * IFRS 16.27 and 38(b): rent that depends on sales or use is not in the lease liability; it is an expense in the period
   * it relates to. A bank payment resolved as variable rent: the part above the scheduled rent it matched (all of it when
   * it matched none), in the functional currency; paid in another currency, at the month's average rate (IAS 21.22).
   * `amount` is null when that rate is missing.
   */
  /** The approved exchange rates in force at the month end, as fx setup data stores them. */
  private async fxRates(tx: Tx, t: string, period: string) {
    const v = inForceOn(await setupVersions(tx, t, "fx"), monthEnd(period));
    return ((v?.data as { rates?: unknown[] } | undefined)?.rates ?? []) as unknown[];
  }

  private async variableRent(tx: Tx, t: string, c: CloseRow) {
    const home = (await entityOf(tx, t))?.currency ?? "";
    return rows<{ lease_id: string; reference: string; paid: string; amount: string | null }>(tx, sql`
      with r as (${averages(await this.fxRates(tx, t, c.period), c.period)}),
      p as (
        select p.lease_id, p.reference, coalesce(nullif(p.paid_in, ''), nullif(${home}, ''), l.currency) as paid,
               p.amount - case when p.expected is null then 0
                               when p.currency is not null and p.currency <> ${home} and p.paid_in = ${home} then coalesce(p.expected_functional, 0)
                               else p.expected end as over
        from ${leaseActualPayments} p join ${leases} l on l.id = p.lease_id
        where p.close_id = ${c.id} and p.tenant_id = ${t} and p.resolution = 'variable')
      select p.lease_id, p.reference, p.paid,
             (case when ${home} = '' or p.paid = ${home} then p.over else round(p.over * (select avg from r where r.cur = upper(p.paid)), 2) end)::numeric(20,2)::text as amount
      from p order by p.reference`);
  }

  /** Variable rent into the batch when it is approved: lease expense against cash or payables, replacing any from an earlier approval. */
  private async addVariable(tx: Tx, t: string, c: CloseRow, batchId: string) {
    await tx.execute(sql`delete from ${leaseJournalLines} where batch_id = ${batchId} and tenant_id = ${t} and kind = 'variable'`);
    const vs = await this.variableRent(tx, t, c);
    const missing = vs.find((v) => v.amount == null);
    if (missing) throw leaseInvalid(`Payment ${missing.reference} was paid in ${missing.paid} and there is no ${missing.paid} rate for ${c.period}. Add it in Settings under exchange rates.`);
    for (const v of vs) {
      if (Number(v.amount) <= 0) continue;
      await tx.execute(sql`
        insert into ${leaseJournalLines} (tenant_id, batch_id, lease_id, account, kind, debit, credit, catch_up)
        values (${t}, ${batchId}, ${v.lease_id}, 'variable_lease_expense', 'variable', ${v.amount}::numeric, 0, false),
               (${t}, ${batchId}, ${v.lease_id}, 'cash_payable', 'variable', 0, ${v.amount}::numeric, false)`);
    }
  }

  /**
   * Add (+1) or remove (-1) a batch's signed amounts to posted balances, in SQL. Posted balances are what the next batch
   * compares the books with (books through P less posted through P-1), so lines written at approval that the books never
   * hold (APPROVAL_KINDS: a realised exchange difference, variable rent) stay out: otherwise the next month would reverse
   * them as a catch up.
   */
  private applyLines(tx: Tx, t: string, batchId: string, sign: 1 | -1) {
    const signed = sign === 1 ? sql`sum(debit - credit)` : sql`sum(credit - debit)`;
    return tx.execute(sql`
      insert into ${leasePostedBalances} (tenant_id, lease_id, account, amount)
      select tenant_id, lease_id, account, ${signed} from ${leaseJournalLines}
      where batch_id = ${batchId} and tenant_id = ${t} and kind not in (${sql.join(APPROVAL_KINDS.map((k) => sql`${k}`), sql`, `)}) group by tenant_id, lease_id, account
      on conflict (lease_id, account) do update set amount = ${leasePostedBalances.amount} + excluded.amount`);
  }

  lock(u: SessionUser, key: string, confirm: string) {
    need.post(u);
    if (confirm !== key) throw leaseInvalid(`Type ${key} to confirm the lock.`, "confirm");
    const t = tid(u);
    return this.tx.run(async (tx) => {
      const p = await this.period(tx, t, key, true);
      const c = await this.close(tx, t, key);
      if (!c) throw leaseInvalid("Start the close first.");
      if (!allStepsDoneExceptPost(c.steps as Step[])) throw leaseInvalid("Finish every close step first.");
      const b = await this.batch(tx, t, c.batchId);
      if (!b || b.status !== "posted") throw leaseInvalid("Post the batch first.");
      await this.applyLines(tx, t, b.id, 1);
      const at = new Date();
      await this.setSteps(tx, t, c, (c.steps as Step[]).map((s) => (s.id === "post" ? { ...s, status: "done", doneBy: u.id, doneAt: at.toISOString() } : s)));
      await tenantScoped(tx, leasePeriods, t).update({ status: "locked", lockedBy: u.id, lockedAt: at }, eq(leasePeriods.id, p.id));
      const nk = nextMonthKey(key);
      const [next] = await tenantScoped(tx, leasePeriods, t).select(eq(leasePeriods.key, nk));
      if (!next) await tenantScoped(tx, leasePeriods, t).insert({ id: newId(), key: nk, status: "open", reopenLog: [] });
      await notify(tx, this.outbox, t, "*", `${key} is locked`, "Changes dated in this period now post as catch ups.", "/leases/close", "close");
      await audit(tx, this.audit, "period.lock", "leases.period", key);
      return { ok: true as const };
    });
  }

  reopen(u: SessionUser, key: string, reason: string) {
    need.admin(u);
    if (!reason.trim()) throw leaseInvalid("A reason is required to reopen a period.", "reason");
    const t = tid(u);
    return this.tx.run(async (tx) => {
      const p = await this.period(tx, t, key, true);
      if (p.status !== "locked") throw leaseInvalid("Only locked periods can be reopened.");
      const [last] = await tenantScoped(tx, leasePeriods, t).select(eq(leasePeriods.status, "locked")).orderBy(sql`${leasePeriods.key} desc`).limit(1);
      if (last?.key !== key) throw leaseInvalid("Only the most recently locked period can be reopened.");
      const nk = nextMonthKey(key);
      if (await this.close(tx, t, nk)) throw leaseInvalid(`${nk} close has started. Cancel it first.`);
      const c = await this.close(tx, t, key);
      const b = await this.batch(tx, t, c?.batchId ?? null);
      if (b) {
        await this.applyLines(tx, t, b.id, -1);
        const e = (await entityOf(tx, t, true))!;
        const seq = e.batchSeq + 1, rid = newId(), at = new Date();
        await tenantScoped(tx, leaseEntities, t).update({ batchSeq: seq }, eq(leaseEntities.id, e.id));
        await tenantScoped(tx, leaseJournalBatches, t).insert({
          id: rid, code: `JB-${key.replace("-", "")}-R${seq}`, period: key, type: "reversal", status: "posted", idempotencyKey: `${b.idempotencyKey}:rev:${seq}`,
          createdBy: u.id, postedAt: at, postedBy: u.id, erpRef: `REV-${b.erpRef ?? b.code}-${seq}`, reversalOf: b.id,
        });
        await tx.execute(sql`
          insert into ${leaseJournalLines} (tenant_id, batch_id, lease_id, account, kind, debit, credit, catch_up)
          select tenant_id, ${rid}, lease_id, account, kind, credit, debit, catch_up from ${leaseJournalLines} where batch_id = ${b.id} and tenant_id = ${t} order by id`);
        await tenantScoped(tx, leaseJournalBatches, t).update({ status: "reversed", reversedBy: u.id }, eq(leaseJournalBatches.id, b.id));
      }
      if (c) await tenantScoped(tx, leaseCloseRuns, t).delete(eq(leaseCloseRuns.id, c.id));
      await tenantScoped(tx, leasePeriods, t).delete(and(eq(leasePeriods.key, nk), eq(leasePeriods.status, "open")));
      await tenantScoped(tx, leasePeriods, t).update({ status: "open", lockedBy: null, lockedAt: null, reopenLog: [...((p.reopenLog as unknown[]) ?? []), { by: u.id, at: new Date().toISOString(), reason }] }, eq(leasePeriods.id, p.id));
      await notify(tx, this.outbox, t, "*", `${key} was reopened`, reason, "/leases/close", "close");
      await audit(tx, this.audit, "period.reopen", "leases.period", key, undefined, reason);
      return { ok: true as const };
    });
  }
}
