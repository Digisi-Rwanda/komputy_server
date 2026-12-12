import { Injectable } from "@nestjs/common";
import { and, asc, eq } from "drizzle-orm";
import { AuditService } from "@/core/db/audit";
import { newId } from "@/core/db/ids";
import { OutboxService } from "@/core/db/outbox";
import { tenantScoped } from "@/core/db/tenant";
import { TxService } from "@/core/db/tx";
import type { SessionUser } from "@/core/http/context";
import { principalOf } from "@/core/auth/principal";
import { leaseEntities, leasePeriods, leases, leaseSetupVersions } from "@/db/schema";
import { ASSET_CLASSES, decStr, isDecimal, isIsoDate, isMonthKey, legacyRole, SETUP_KINDS } from "@/domain/leases";
import { audit, entityOf, FRAMEWORKS, ifrs18Required, recalcBooks, iso, leaseConflict, leaseForbidden, leaseInvalid, leaseNotFound, members, need, notify, serSetup, setupStatus, setupVersions, tid } from "../common";
import type { EntityDto, SetupDto } from "./leases-setup.dto";

const LABEL: Record<string, string> = { gl: "GL mapping", curves: "Discount rate curve", policies: "Policy", fx: "Exchange rates" };
const rateOk = (r: unknown) => isDecimal(r) && Number(r) > 0 && Number(r) <= 0.4; // bounds check only, value stays a string

/** Port of service.py _validate_setup: normalised data, decimals kept as strings. */
function validateSetup(kind: string, data: Record<string, any>) {
  if (kind === "policies") {
    const dc = data.dayCount || "periodic";
    if (!["periodic", "act365"].includes(dc)) throw leaseInvalid("Interest convention must be periodic or act365.");
    for (const k of ["shortTermClasses", "separateNonLeaseClasses"])
      if ((data[k] ?? []).some((c: string) => !(ASSET_CLASSES as readonly string[]).includes(c))) throw leaseInvalid("Unknown asset class in policy.");
    for (const k of ["lowValueThreshold", "capitalisationThreshold"]) if (data[k] != null && data[k] !== "" && !isDecimal(data[k])) throw leaseInvalid(`“${data[k]}” isn't a number.`);
    return {
      dayCount: dc, shortTermClasses: data.shortTermClasses ?? [], lowValueElection: !!data.lowValueElection, lowValueThreshold: decStr(data.lowValueThreshold),
      separateNonLeaseClasses: data.separateNonLeaseClasses ?? [], capitalisationThreshold: decStr(data.capitalisationThreshold),
    };
  }
  if (kind === "curves") {
    if (!String(data.source ?? "").trim()) throw leaseInvalid("Say where the rates come from (evidence).", "source");
    const pts: any[] = data.points ?? [];
    if (!pts.length) throw leaseInvalid("Add at least one term.");
    const seen = new Set<string>();
    for (const p of pts) {
      if (!rateOk(p.rate)) throw leaseInvalid(`${p.termYears}-year rate must be between 0% and 40%.`);
      const key = `${p.currency}|${p.termYears}`;
      if (seen.has(key)) throw leaseInvalid("Each term can appear once.");
      seen.add(key);
    }
    return {
      source: String(data.source).trim(),
      points: pts.map((p) => ({ currency: String(p.currency), termYears: Number(p.termYears), rate: decStr(p.rate) }))
        .sort((a, b) => a.currency.localeCompare(b.currency) || a.termYears - b.termYears),
    };
  }
  if (kind === "fx") {
    // IAS 21: functional currency units per one unit of the lease currency; closing for balances, average for the month's transactions.
    if (!String(data.source ?? "").trim()) throw leaseInvalid("Say where the rates come from (for example the central bank).", "source");
    const seen = new Set<string>();
    const rates = (data.rates ?? []).map((r: any) => {
      const currency = String(r.currency ?? "").trim().toUpperCase(), month = String(r.month ?? "");
      if (!/^[A-Z]{3}$/.test(currency)) throw leaseInvalid(`“${r.currency}” isn't a currency code.`);
      if (!isMonthKey(month)) throw leaseInvalid(`“${r.month}” isn't a month (YYYY-MM).`);
      for (const k of ["closing", "average"]) if (!isDecimal(r[k]) || Number(r[k]) <= 0) throw leaseInvalid(`${currency} ${month}: the ${k} rate must be a number above zero.`);
      if (seen.has(`${currency}|${month}`)) throw leaseInvalid(`${currency} ${month} appears twice.`);
      seen.add(`${currency}|${month}`);
      return { currency, month, closing: decStr(r.closing), average: decStr(r.average) };
    });
    if (!rates.length) throw leaseInvalid("Add at least one rate.");
    return { source: String(data.source).trim(), rates: rates.sort((a: any, b: any) => a.currency.localeCompare(b.currency) || a.month.localeCompare(b.month)) };
  }
  if (kind === "gl") return { accounts: Object.fromEntries(Object.entries(data.accounts ?? {}).map(([k, v]) => [k, String(v).trim()])) };
  throw leaseNotFound();
}

@Injectable()
export class LeasesSetupService {
  constructor(private readonly tx: TxService, private readonly outbox: OutboxService, private readonly audit: AuditService) {}

  get(u: SessionUser) {
    const t = tid(u);
    return this.tx.run(async (tx) => {
      const [e, sv, status, periods, ms] = [await entityOf(tx, t), await setupVersions(tx, t), await setupStatus(tx, t),
        await tenantScoped(tx, leasePeriods, t).select().orderBy(asc(leasePeriods.key)), await members(tx, t)];
      const stepOf = (k: string, done: boolean) => {
        const vs = sv.filter((v) => v.kind === k);
        return vs.some((v) => v.status === "in_review") ? "pending" : done ? "approved" : vs.length ? "draft" : "not-started";
      };
      return {
        status,
        steps: [
          { id: "entity", label: "Entity", status: status.entity ? "approved" : "not-started" },
          { id: "gl", label: "GL mapping", status: stepOf("gl", status.gl) },
          { id: "periods", label: "Periods", status: status.periods ? "approved" : "not-started" },
          { id: "policies", label: "Policies", status: stepOf("policies", status.policy) },
          { id: "rates", label: "Rate curves", status: stepOf("curves", status.rates) },
        ] as { id: string; label: string; status: "approved" | "pending" | "draft" | "not-started" }[],
        entity: e && { id: e.id, name: e.name, currency: e.currency, country: e.country, fyStartMonth: e.fyStartMonth,
          ifrs18From: e.ifrs18From ?? null, ifrs18Required: ifrs18Required(e.fyStartMonth), interestPaidActivity: e.interestPaidActivity === "operating" ? "operating" as const : "financing" as const },
        book: e && { id: e.id, entityId: e.id, name: e.bookName, framework: e.framework, standardVersion: e.standardVersion },
        periods: periods.map((p) => ({ key: p.key, status: p.status, lockedBy: p.lockedBy, lockedAt: iso(p.lockedAt), reopenLog: p.reopenLog })),
        policies: sv.filter((v) => v.kind === "policies").map(serSetup),
        curves: sv.filter((v) => v.kind === "curves").map(serSetup),
        gl: sv.filter((v) => v.kind === "gl").map(serSetup),
        fx: sv.filter((v) => v.kind === "fx").map(serSetup),
        members: ms, meId: u.id, role: legacyRole(principalOf(u)),
      };
    });
  }

  saveEntity(u: SessionUser, b: EntityDto) {
    need.admin(u);
    const t = tid(u);
    const name = b.name.trim(), book = b.bookName.trim(), currency = b.currency.toUpperCase(), fy = b.fyStartMonth || 1;
    if (!name) throw leaseInvalid("Entity name is required.", "name");
    if (!book) throw leaseInvalid("Name the reporting book.", "book");
    if (currency.length !== 3) throw leaseInvalid("Pick a 3 letter currency code.", "currency");
    if (fy < 1 || fy > 12) throw leaseInvalid("Financial year must start in month 1 to 12.");
    return this.tx.run(async (tx) => {
      const e = await entityOf(tx, t, true);
      const [has] = await tenantScoped(tx, leases, t).select().limit(1);
      const framework = b.framework ?? (e?.framework === "SMES" ? "SMES" : "IFRS16");
      // IFRS 18.C1: from the first year beginning on or after 1 January 2027, or an earlier year when applied early.
      const ifrs18From = b.ifrs18From === undefined ? (e?.ifrs18From ?? null) : b.ifrs18From;
      if (ifrs18From && ifrs18From !== ifrs18Required(fy)) {
        if (Number(ifrs18From.slice(5, 7)) !== fy) throw leaseInvalid("IFRS 18 starts on the first day of a financial year.", "ifrs18From");
        if (ifrs18From > ifrs18Required(fy)) throw leaseInvalid(`IFRS 18 is required from ${ifrs18Required(fy)}; only an earlier year can be chosen.`, "ifrs18From");
      }
      const interestPaidActivity = b.interestPaidActivity ?? (e?.interestPaidActivity === "operating" ? "operating" : "financing");
      const vals = { name, country: b.country ?? "", bookName: book, currency, fyStartMonth: fy, framework, standardVersion: FRAMEWORKS[framework],
        ifrs18From: ifrs18From && ifrs18From !== ifrs18Required(fy) ? ifrs18From : null, interestPaidActivity };
      if (!e) await tenantScoped(tx, leaseEntities, t).insert({ id: newId(), ...vals });
      else {
        if (has && (e.currency !== currency || e.fyStartMonth !== fy)) throw leaseInvalid("Currency and financial year are locked once leases exist.");
        await tenantScoped(tx, leaseEntities, t).update({ ...vals, updatedAt: new Date() }, eq(leaseEntities.id, e.id));
      }
      await audit(tx, this.audit, "setup.entity", "leases.entity", e?.id ?? null, vals, e && e.framework !== framework ? `Framework changed from ${e.framework} to ${framework}` : undefined);
      // A different framework changes how every lease is booked (IFRS 16 or Section 20): recompute them all.
      const recalculated = e && e.framework !== framework ? await recalcBooks(tx, this.outbox, t, u.id) : 0;
      return { ok: true as const, recalculated };
    });
  }

  openFirstPeriod(u: SessionUser, key: string) {
    need.admin(u);
    const t = tid(u);
    return this.tx.run(async (tx) => {
      const [any] = await tenantScoped(tx, leasePeriods, t).select().limit(1);
      if (any) throw leaseInvalid("Periods already exist.");
      if (!isMonthKey(key)) throw leaseInvalid("Pick a valid month.");
      await tenantScoped(tx, leasePeriods, t).insert({ id: newId(), key, status: "open", reopenLog: [] });
      await audit(tx, this.audit, "setup.period", "leases.period", key);
      return { ok: true as const };
    });
  }

  submitSetup(u: SessionUser, kind: string, b: SetupDto) {
    need.admin(u);
    if (!(SETUP_KINDS as readonly string[]).includes(kind)) throw leaseNotFound();
    const t = tid(u);
    if (!isIsoDate(b.effectiveFrom)) throw leaseInvalid("Effective date is required.", "effectiveFrom");
    const clean = validateSetup(kind, b.data as Record<string, any>);
    return this.tx.run(async (tx) => {
      const vs = await setupVersions(tx, t, kind);
      if (vs.length && !b.reason.trim()) throw leaseInvalid("Give a reason for the change.", "reason");
      if (vs.some((v) => v.status === "in_review")) throw leaseConflict("Another change is waiting for approval. Approve or withdraw it first.");
      const first = !vs.length, version = (vs[vs.length - 1]?.version ?? 0) + 1;
      await tenantScoped(tx, leaseSetupVersions, t).insert({
        id: newId(), kind, version, effectiveFrom: b.effectiveFrom, status: first ? "approved" : "in_review", reason: b.reason || "Initial setup",
        data: clean, createdBy: u.id, approvedBy: first ? u.id : null, approvedAt: first ? new Date() : null,
      });
      if (!first) await notify(tx, this.outbox, t, "*reviewer", `${LABEL[kind]} v${version} needs approval`, b.reason, "/leases/inbox");
      await audit(tx, this.audit, `setup.${kind}.submit`, "leases.setup", `${kind}:v${version}`, clean, b.reason);
      return { version };
    });
  }

  decideSetup(u: SessionUser, kind: string, version: number, approve: boolean, comment: string) {
    need.review(u);
    const t = tid(u);
    return this.tx.run(async (tx) => {
      const [v] = await tenantScoped(tx, leaseSetupVersions, t).select(and(eq(leaseSetupVersions.kind, kind), eq(leaseSetupVersions.version, version))).for("update");
      if (!v || v.status !== "in_review") throw leaseConflict("This change is no longer waiting for approval.");
      if (v.createdBy === u.id) throw leaseForbidden("You can't approve your own change.");
      if (approve) await tenantScoped(tx, leaseSetupVersions, t).update({ status: "approved", approvedBy: u.id, approvedAt: new Date() }, eq(leaseSetupVersions.id, v.id));
      else await tenantScoped(tx, leaseSetupVersions, t).delete(eq(leaseSetupVersions.id, v.id));
      await notify(tx, this.outbox, t, v.createdBy, `${approve ? "Approved" : "Rejected"}: ${kind} v${version}`, comment, "/leases/setup");
      await audit(tx, this.audit, `setup.${kind}.${approve ? "approve" : "reject"}`, "leases.setup", `${kind}:v${version}`, undefined, comment);
      return { ok: true as const };
    });
  }
}
