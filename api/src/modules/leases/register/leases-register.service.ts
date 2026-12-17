import { bumpUsage } from "@/modules/entitlements/entitlements.read";
import { Injectable } from "@nestjs/common";
import { and, asc, desc, eq, inArray, ne, sql } from "drizzle-orm";
import { AuditService } from "@/core/db/audit";
import { AppError } from "@/core/http/errors";
import type { Tx } from "@/core/db/db";
import { newId } from "@/core/db/ids";
import { OutboxService } from "@/core/db/outbox";
import { tenantScoped } from "@/core/db/tenant";
import { TxService } from "@/core/db/tx";
import type { SessionUser } from "@/core/http/context";
import { StorageService } from "@/core/storage/storage.service";
import {
  auditLogs,
  files,
  leaseBooks,
  leaseClassifications,
  leaseCounterparties,
  leaseDocuments,
  leaseEntities,
  leaseImportBatches,
  leaseImportRows,
  leases,
  leaseSavedViews,
  leasePaymentLines,
  leaseVersions,
} from "@/db/schema";
import {
  ASSET_CLASSES,
  ASSET_LABELS,
  canDecideVersion,
  chainOf,
  isExempt,
  isIsoDate,
  pendingOf,
  registerStatus,
  termYears,
  inForce,
} from "@/domain/leases";
import {
  adminOf,
  approverIds,
  audit,
  completeUpload,
  docsOf,
  entityOf,
  inForceOn,
  iso,
  leaseConflict,
  leaseForbidden,
  leaseInvalid,
  leaseNotFound,
  loadLease,
  members,
  nameMap,
  need,
  notify,
  presignUpload,
  nextRev,
  requireSetup,
  rows,
  serDoc,
  serVersion,
  setupVersions,
  storageKey,
  tid,
  today,
  touch,
  vlike,
  type CompleteIn,
  type LeaseRow,
  type UploadIn,
  type VersionRow,
  recalcBooks,
} from "../common";
import type { z } from "zod";
import { LeasesPyJobs, raiseEngineErrors } from "../py-jobs";
import type {
  ClassifyDto,
  CreateDto,
  EventDto,
  ListQueryDto,
  PatchDto,
  RateOverrideDto,
} from "./leases-register.dto";

const DOC_TYPES = new Set([
  "application/pdf",
  "image/png",
  "image/jpeg",
  "image/webp",
]);
const LEASE_FIELDS = [
  "name",
  "currency",
  "assetClass",
  "counterpartyId",
  "location",
  "ownerId",
  "costCentre",
  "contractTotal",
  "signatureDate",
  "contractEndDate",
  "wizardStep",
] as const;
const VERSION_INPUTS = [
  "terms",
  "assessment",
  "rate",
  "effectiveDate",
  "scopeDecrease",
  "terminationPenalty",
] as const;
const VIEWS: Record<string, (s: string) => boolean> = {
  all: () => true,
  active: (s) => ["approved", "modified", "expiring"].includes(s),
  drafts: (s) => s === "draft",
  submitted: (s) => s === "submitted",
  expiring: (s) => s === "expiring",
};
const ACTION_LABEL: Record<string, string> = {
  "leases.lease.create": "Created draft",
  "leases.lease.submit": "Submitted for approval",
  "leases.lease.approve": "Approved",
  "leases.lease.return": "Returned for changes",
  "leases.lease.withdraw": "Withdrew from review",
  "leases.lease.event": "Started an event",
  "leases.lease.doc": "Attached a document",
  "leases.lease.doc_delete": "Removed a document",
  "leases.lease.discard_change": "Discarded a change",
  "leases.lease.rate_override": "Overrode the discount rate",
  "leases.lease.calculate": "Requested a calculation",
};

export const blankTerms = () => ({
  commencementDate: "",
  endDate: "",
  manualLines: [],
  nonLeasePerPayment: "0",
  separateNonLease: true,
  prepaidBeforeCommencement: "0",
  initialDirectCosts: "0",
  incentivesReceived: "0",
  restorationEstimate: "0",
  paymentRule: {
    amount: "",
    frequency: "monthly",
    timing: "arrears",
    escalation: { type: "none" },
    rentFreeMonths: 0,
  },
});
export const blankAssessment = () => ({
  identifiedAsset: null,
  rightToControl: null,
  exemption: null,
  exemptionRationale: "",
  options: [],
  purchaseOption: { exists: false, reasonablyCertain: null, rationale: "" },
  termRationale: "",
});

const currencyOf = (v: unknown) => {
  const c = String(v ?? "").trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(c)) throw leaseInvalid("Pick a 3 letter currency code, like USD.", "currency");
  return c;
};
const coerce = (k: string, v: unknown): unknown => {
  if (k === "currency") return currencyOf(v);
  if (k === "signatureDate" || k === "contractEndDate") {
    if (!v) return null;
    if (!isIsoDate(v)) throw leaseInvalid(`“${v}” isn't a valid date.`);
    return v;
  }
  if (k === "contractTotal") {
    if (v === null || v === undefined || v === "") return null;
    if (!/^-?\d+(\.\d+)?$/.test(String(v).trim()))
      throw leaseInvalid(`“${v}” isn't a number.`);
    return String(v).trim();
  }
  if (k === "wizardStep")
    return Math.max(0, Math.min(4, Math.trunc(Number(v) || 0)));
  if (
    k === "assetClass" &&
    !(ASSET_CLASSES as readonly string[]).includes(String(v))
  )
    throw leaseInvalid("Unknown asset class.");
  return v ?? "";
};
const decOrNull = (v: unknown) => {
  if (v === null || v === undefined || v === "") return null;
  if (!/^-?\d+(\.\d+)?$/.test(String(v).trim()))
    throw leaseInvalid(`“${v}” isn't a number.`);
  return String(v).trim();
};
const versionValue = (v: VersionRow, k: string) =>
  ({
    terms: v.terms,
    assessment: v.assessment,
    rate: v.rate,
    effectiveDate: v.effectiveDate ? String(v.effectiveDate) : "",
    scopeDecrease: v.scopeDecrease,
    terminationPenalty: v.terminationPenalty,
  })[k];
const CALC_RESET = {
  calcAt: null,
  calcLiability: null,
  calcRou: null,
  calcChecksOk: null,
  inputChecksum: null,
} as const;

type SubRec = { framework?: string; classification?: string; start: string; endDate: string; ended?: string; sublessee: string };
/** Why a class decision can't stand while part of the lease is sublet under a finance lease recorded under Section 20:
 * the lease must be a finance lease for as long as each such sublease runs. Null when it can. */
export function financeSubleaseBlocks(vs: { status: string; n: number; effectiveDate: string | Date | null; terms: unknown }[], decision: string | null | undefined, changeFrom: number | null): string | null {
  const live = [...vs].filter((v) => v.status === "approved").sort((a, b) => b.n - a.n)[0];
  const subs = (((live?.terms ?? {}) as { subleases?: SubRec[] }).subleases ?? []).filter((x) => x.framework === "SMES" && x.classification === "finance");
  if (!subs.length) return null;
  const day = (d: string | Date | null) => (d == null ? "" : typeof d === "string" ? d : d.toISOString()).slice(0, 10);
  const lastDay = (x: SubRec) => (x.ended ? day(new Date(Date.parse(x.ended) - 86400000)) : x.endDate);
  const at = changeFrom != null ? vs.find((v) => v.n === changeFrom) : undefined;
  const on = at ? day(at.effectiveDate) : null;
  const clash = !decision ? subs[0]
    : decision === "operating" ? (on == null ? subs[0] : subs.find((x) => x.start < on))
    : on != null ? subs.find((x) => lastDay(x) >= on) : undefined;
  return clash ? `Part of this lease is sublet to ${clash.sublessee} under a finance lease, so it has to stay a finance lease while that sublease runs. Record that the sublease ended first, or keep the class.` : null;
}

@Injectable()
export class LeasesRegisterService {
  constructor(
    private readonly tx: TxService,
    private readonly outbox: OutboxService,
    private readonly audit: AuditService,
    private readonly storage: StorageService,
    private readonly py: LeasesPyJobs,
  ) {}

  // ─── Register list, saved views, counterparties ──────────────────────────

  list(u: SessionUser, q: ListQueryDto) {
    const t = tid(u);
    return this.tx.run(async (tx) => {
      let filter = {
        view: q.view,
        q: q.q,
        assetClass: q.assetClass,
        status: q.status,
      };
      if (q.savedViewId) {
        const [sv] = await tenantScoped(tx, leaseSavedViews, t).select(
          eq(leaseSavedViews.id, q.savedViewId),
        );
        if (sv && (sv.userId === u.id || isShared(sv.query))) {
          const p = new URLSearchParams(sv.query);
          filter = {
            view: (p.get("view") as never) ?? "all",
            q: p.get("q") ?? undefined,
            assetClass: p.get("assetClass") ?? undefined,
            status: p.get("status") ?? undefined,
          };
        }
      }
      const all = await this.registerRows(tx, t);
      const counts = Object.fromEntries(
        Object.entries(VIEWS).map(([k, f]) => [
          k,
          all.filter((r) => f(r.status)).length,
        ]),
      );
      const needle = filter.q?.toLowerCase();
      const items = all.filter(
        (r) =>
          (VIEWS[filter.view] ?? VIEWS.all)(r.status) &&
          (!needle ||
            `${r.code} ${r.name} ${r.counterparty} ${r.assetClassLabel}`
              .toLowerCase()
              .includes(needle)) &&
          (!filter.assetClass ||
            r.assetClass === filter.assetClass ||
            r.assetClassLabel === filter.assetClass) &&
          (!filter.status || r.status === filter.status),
      );
      // IAS 21: the total is in the functional currency; a lease in a currency with no closing rate yet is left out, and named.
      // Only leases on the books count: a draft or a lease waiting for its first approval is a preview (as on the dashboard).
      const booked = items.filter((r) => r.onBooks);
      const liab = booked
        .map((r) => r.liabilityHome)
        .filter((x): x is string => !!x);
      const [{ total }] = await rows<{ total: string }>(
        tx,
        sql`select coalesce(sum(v::numeric), 0)::numeric(20,2)::text as total from unnest(${`{${liab.join(",")}}`}::text[]) v`,
      );
      const untranslated = [...new Set(booked.filter((r) => r.liability && !r.liabilityHome).map((r) => r.currency))].sort();
      const currency = (await entityOf(tx, t))?.currency ?? "";
      const pageItems = q.page ? items.slice((q.page - 1) * q.pageSize, q.page * q.pageSize) : items;
      return { items: pageItems, total: items.length, totalLiability: total, currency, untranslated, counts };
    });
  }

  /** "2026-01" → "2025-12". */
  private static prevMonthOf(m: string) { const [y, mo] = m.split("-").map(Number); return mo === 1 ? `${y - 1}-12` : `${y}-${String(mo - 1).padStart(2, "0")}`; }

  /** One row per lease in the redesigned register shape; liability = books closing at today (Postgres reads the jsonb). */
  private async registerRows(tx: Tx, t: string) {
    const [ls, vs, cps, e, names] = [
      await tenantScoped(tx, leases, t)
        .select()
        .orderBy(desc(leases.updatedAt)),
      await tenantScoped(tx, leaseVersions, t)
        .select()
        .orderBy(asc(leaseVersions.n)),
      await tenantScoped(tx, leaseCounterparties, t).select(),
      await entityOf(tx, t),
      await nameMap(tx, t),
    ];
    const books = new Map(
      (
        await rows<{
          lease_id: string;
          liab: string | null;
          rou: string | null;
        }>(
          tx,
          sql`
      select b.lease_id, x.r->>'liabClosing' as liab, x.r->>'rouClosing' as rou from ${leaseBooks} b
      left join lateral (select r from jsonb_array_elements(b.rows) r where r->>'periodEnd' <= ${today()} order by r->>'periodEnd' desc limit 1) x on true
      where b.tenant_id = ${t}`,
        )
      ).map((b) => [b.lease_id, b]),
    );
    const cp = new Map(cps.map((c) => [c.id, c.name]));
    const byLease = new Map<string, VersionRow[]>();
    for (const v of vs)
      byLease.set(v.leaseId, [...(byLease.get(v.leaseId) ?? []), v]);
    const now = today();
    // a lease in another currency at the closing rate of the month its balance is for (IAS 21.23): the balance is the
    // latest month-end on or before today, so the month before this one unless today is the last day of the month
    const home = e?.currency ?? "";
    const tomorrow = new Date(`${now}T00:00:00Z`); tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
    const balMonth = tomorrow.getUTCDate() === 1 ? now.slice(0, 7) : LeasesRegisterService.prevMonthOf(now.slice(0, 7));
    const fxData = inForceOn(await setupVersions(tx, t, "fx"), now)?.data as { rates?: { currency: string; month: string; closing: string }[] } | undefined;
    const closing = new Map<string, string>();
    for (const r of [...(fxData?.rates ?? [])].sort((a, b) => a.month.localeCompare(b.month))) if (r.month <= balMonth) closing.set(String(r.currency).toUpperCase(), String(r.closing));
    const out = ls.map((l) => {
      const lv = byLease.get(l.id) ?? [],
        ch = chainOf(lv),
        cur = ch[ch.length - 1] ?? lv[0],
        status = registerStatus(lv.map(vlike), now);
      const b = books.get(l.id),
        first = ch[0] ?? lv[0];
      // the version in force: an expensed lease that stopped qualifying is on the balance sheet (IFRS 16.7)
      const exempt = isExempt(cur)
        ? String((cur!.assessment as Record<string, unknown>).exemption)
        : null;
      const terms = (cur?.terms ?? {}) as Record<string, string>;
      return {
        id: l.id,
        code: l.code,
        name: l.name,
        counterparty: cp.get(l.counterpartyId) ?? "",
        counterpartyId: l.counterpartyId,
        assetClass: l.assetClass,
        assetClassLabel: ASSET_LABELS[l.assetClass] ?? l.assetClass,
        entity: e?.name ?? "",
        location: l.location,
        start:
          (first?.terms as Record<string, string>)?.commencementDate || null,
        end: terms.endDate || null,
        liability:
          status === "terminated"
            ? "0.00"
            : b
              ? (b.liab ?? "0.00")
              : (cur?.calcLiability ?? null),
        rouAsset:
          status === "terminated"
            ? "0.00"
            : b
              ? (b.rou ?? "0.00")
              : (cur?.calcRou ?? null),
        rate: exempt
          ? null
          : (cur?.rate as Record<string, string>)?.value || null,
        status,
        exempt,
        createdBy: names.get(l.ownerId) ?? "",
        createdById: l.ownerId,
        updatedAt: iso(l.updatedAt),
        rev: l.rev,
        currency: l.currency,
        fxRate: !home || l.currency === home ? null : (closing.get(l.currency) ?? null),
        liabilityHome: null as string | null,
        rouHome: null as string | null,
        // the figure comes from the approved schedule; a lease waiting for its first approval only has a preview
        onBooks: !!b || status === "terminated",
      };
    });
    // in Postgres numeric, as every other sum here: home amount = own amount x closing rate (1 at home)
    const conv = out.map((r) => [r.liability ?? "", r.rouAsset ?? "", !home || r.currency === home ? "1" : (r.fxRate ?? "")]);
    const res = await rows<{ i: number; l: string | null; r: string | null }>(
      tx,
      sql`select i::int as i, case when a <> '' and x <> '' then (a::numeric * x::numeric)::numeric(20,2)::text end as l,
                 case when b <> '' and x <> '' then (b::numeric * x::numeric)::numeric(20,2)::text end as r
          from unnest(${`{${conv.map((c) => `"${c[0]}"`).join(",")}}`}::text[], ${`{${conv.map((c) => `"${c[1]}"`).join(",")}}`}::text[], ${`{${conv.map((c) => `"${c[2]}"`).join(",")}}`}::text[]) with ordinality u(a, b, x, i)`,
    );
    for (const x of res) Object.assign(out[x.i - 1], { liabilityHome: x.l, rouHome: x.r });
    return out;
  }

  views(u: SessionUser) {
    const t = tid(u);
    return this.tx.run(async (tx) =>
      (
        await tenantScoped(tx, leaseSavedViews, t)
          .select()
          .orderBy(asc(leaseSavedViews.createdAt))
      )
        .filter((v) => v.userId === u.id || isShared(v.query))
        .map((v) => ({ id: v.id, name: v.name, query: stripShared(v.query), shared: isShared(v.query), mine: v.userId === u.id })),
    );
  }
  saveView(u: SessionUser, name: string, query: string, shared = false) {
    const t = tid(u),
      n = name.trim();
    if (!n) throw leaseInvalid("Name the view.", "name");
    return this.tx.run(async (tx) => {
      const id = newId();
      await tenantScoped(tx, leaseSavedViews, t).insert({
        id,
        userId: u.id,
        name: n,
        query: shared ? withShared(query) : stripShared(query),
      });
      return { id };
    });
  }
  deleteView(u: SessionUser, id: string) {
    const t = tid(u);
    return this.tx.run(async (tx) => {
      await tenantScoped(tx, leaseSavedViews, t).delete(
        and(eq(leaseSavedViews.id, id), eq(leaseSavedViews.userId, u.id)),
      );
      return { ok: true as const };
    });
  }

  counterparties(u: SessionUser) {
    const t = tid(u);
    return this.tx.run(async (tx) =>
      (
        await tenantScoped(tx, leaseCounterparties, t)
          .select()
          .orderBy(asc(leaseCounterparties.name))
      ).map((c) => ({ id: c.id, name: c.name, vendorRef: c.vendorRef })),
    );
  }
  addCounterparty(u: SessionUser, name: string, vendorRef?: string) {
    need.prepare(u);
    const t = tid(u),
      n = name.trim();
    if (!n) throw leaseInvalid("Name is required.", "name");
    return this.tx.run(async (tx) => {
      const [ex] = await tenantScoped(tx, leaseCounterparties, t).select(
        sql`lower(${leaseCounterparties.name}) = ${n.toLowerCase()}`,
      );
      if (ex) return { id: ex.id };
      const id = newId();
      await tenantScoped(tx, leaseCounterparties, t).insert({
        id,
        name: n,
        vendorRef: vendorRef || null,
      });
      return { id };
    });
  }

  // ─── Lease: create / read / autosave / discard ───────────────────────────

  create(u: SessionUser, b: CreateDto) {
    need.prepare(u);
    const t = tid(u);
    if (!(ASSET_CLASSES as readonly string[]).includes(b.assetClass))
      throw leaseInvalid("Unknown asset class.", "assetClass");
    return this.tx.run(async (tx) => {
      await requireSetup(tx, t);
      const e = (await entityOf(tx, t, true))!;
      const seq = e.leaseSeq + 1;
      await tenantScoped(tx, leaseEntities, t).update(
        { leaseSeq: seq },
        eq(leaseEntities.id, e.id),
      );
      const id = newId(),
        code = `L-${String(seq).padStart(4, "0")}`;
      await tenantScoped(tx, leases, t).insert({
        id,
        code,
        name: b.name.trim(),
        assetClass: b.assetClass,
        counterpartyId: b.counterpartyId,
        entityId: e.id,
        location: b.location,
        currency: b.currency ? currencyOf(b.currency) : e.currency,
        ownerId: u.id,
        costCentre: "",
        wizardStep: 0,
        rev: 1,
      });
      await tenantScoped(tx, leaseVersions, t).insert({
        id: newId(),
        leaseId: id,
        n: 1,
        status: "draft",
        event: "initial",
        reason: "New lease",
        terms: blankTerms(),
        assessment: blankAssessment(),
        rate: { value: "", source: "curve" },
        comments: [],
        createdBy: u.id,
      });
      await audit(tx, this.audit, "lease.create", "leases.lease", id, { code });
      return { id, rev: 1, code };
    });
  }

  get(u: SessionUser, leaseId: string) {
    const t = tid(u);
    return this.tx.run(async (tx) => {
      const { lease, vs } = await loadLease(tx, t, leaseId);
      return this.serialize(tx, t, lease, vs);
    });
  }

  /** IFRS for SMEs: how the lease is classified (the engine's applied class with reasons, and the reviewer's decision). */
  classification(u: SessionUser, leaseId: string) {
    const t = tid(u);
    return this.tx.run(async (tx) => {
      const { lease } = await loadLease(tx, t, leaseId);
      const e = await entityOf(tx, t);
      const [b] = await tenantScoped(tx, leaseBooks, t).select(eq(leaseBooks.leaseId, lease.id));
      const [c] = await tenantScoped(tx, leaseClassifications, t).select(eq(leaseClassifications.leaseId, lease.id));
      const applied = (b?.classification ?? null) as { class: string; suggested: string; decided: boolean; reasons: string[]; inflationLinked: boolean; changes?: { n: number; from: string; event: string; suggested: string; reasons: string[] }[];
        changeFrom?: number; changeDate?: string; changeRate?: string; changeAtFairValue?: boolean } | null;
      return {
        framework: e?.framework ?? "IFRS16", treatment: b?.treatment ?? null,
        applied: applied && { class: applied.class, suggested: applied.suggested, decided: applied.decided, reasons: applied.reasons ?? [], inflationLinked: !!applied.inflationLinked,
          changes: applied.changes ?? [], changeFrom: applied.changeFrom ?? null, changeDate: applied.changeDate ?? null, changeRate: applied.changeRate ?? null, changeAtFairValue: !!applied.changeAtFairValue },
        decision: (c?.decision as "finance" | "operating" | null) ?? null, rationale: c?.rationale ?? "", facts: (c?.facts ?? {}) as Record<string, never>,
        decidedBy: c?.decidedBy ?? null, decidedAt: c?.decidedAt ? iso(c.decidedAt) : null,
      };
    });
  }

  /** A reviewer confirms or overrides the class and records the facts; the books are recalculated with it. */
  classify(u: SessionUser, leaseId: string, b: ClassifyDto) {
    need.review(u);
    const t = tid(u);
    return this.tx.run(async (tx) => {
      const { lease, vs } = await loadLease(tx, t, leaseId);
      const e = await entityOf(tx, t);
      if (e?.framework !== "SMES") throw leaseInvalid("Finance and operating classification applies to companies on IFRS for SMEs. Change the framework in Settings first.");
      if (b.decision && !b.rationale.trim()) throw leaseInvalid("Say why the lease is a finance or an operating lease.", "rationale");
      if ((vs[0]?.terms as { saleLeaseback?: { isSale?: boolean } } | null)?.saleLeaseback?.isSale === false)
        throw leaseInvalid("There is no lease to classify: you can buy the asset back, so nothing was sold or leased and the proceeds are a loan (IFRS for SMEs 23.51).", "decision");
      const { changeFrom, changeFairValue, ...rest } = b.facts;
      if (changeFrom != null) {
        const v = vs.find((x) => x.n === changeFrom && x.status === "approved");
        if (!v || !["modification", "term"].includes(v.event)) throw leaseInvalid("Pick a change you and the lessor agreed to, and that is approved.", "decision");
        if (!b.decision) throw leaseInvalid("Say what the lease was until the change: a finance or an operating lease.", "decision");
      }
      // part of the asset sublet under a finance lease (Section 20, 20.17) can only come from a finance lease
      const blocked = financeSubleaseBlocks(vs, b.decision, changeFrom ?? null);
      if (blocked) throw leaseInvalid(blocked, "decision");
      // the rate of the change isn't kept from the last decision: the engine looks it up again for the one saved now
      // checkedTo: the last agreed change this decision has looked at, so the lease asks again only after a later one (20.8)
      const agreed = vs.filter((x) => x.status === "approved" && ["modification", "term"].includes(x.event)).map((x) => x.n);
      const facts = {
        ...rest, ...(changeFrom != null && { changeFrom, changeFairValue: b.decision === "operating" ? (changeFairValue ?? null) : null }),
        ...(b.decision && agreed.length && { checkedTo: Math.max(...agreed) }),
      };
      const vals = { decision: b.decision, facts, rationale: b.rationale.trim(), decidedBy: u.id, decidedAt: new Date(), updatedAt: new Date() };
      await tx.insert(leaseClassifications).values({ leaseId: lease.id, tenantId: t, ...vals })
        .onConflictDoUpdate({ target: leaseClassifications.leaseId, set: vals });
      await recalcBooks(tx, this.outbox, t, u.id, [lease.id]);
      await audit(tx, this.audit, "lease.classify", "leases.lease", lease.id, { decision: b.decision, facts }, b.rationale);
      return { ok: true as const };
    });
  }

  private async serialize(tx: Tx, t: string, l: LeaseRow, vs: VersionRow[]) {
    const docs = await docsOf(tx, t, [l.id]);
    const names = await nameMap(tx, t);
    const [cp] = l.counterpartyId
      ? await tenantScoped(tx, leaseCounterparties, t).select(
          eq(leaseCounterparties.id, l.counterpartyId),
        )
      : [];
    return {
      id: l.id,
      code: l.code,
      name: l.name,
      assetClass: l.assetClass,
      assetClassLabel: ASSET_LABELS[l.assetClass] ?? l.assetClass,
      counterpartyId: l.counterpartyId,
      counterparty: cp?.name ?? "",
      entityId: l.entityId,
      location: l.location,
      currency: l.currency,
      ownerId: l.ownerId,
      costCentre: l.costCentre,
      contractTotal: l.contractTotal,
      signatureDate: l.signatureDate ? String(l.signatureDate) : null,
      contractEndDate: l.contractEndDate ? String(l.contractEndDate) : null,
      status: registerStatus(vs.map(vlike), today()),
      exempt: isExempt(chainOf(vs).at(-1) ?? vs[0]),
      versions: vs.map((v) => serVersion(v, names)),
      docs: docs.map(serDoc),
      wizardStep: l.wizardStep,
      createdAt: iso(l.createdAt),
      updatedAt: iso(l.updatedAt),
      rev: l.rev,
      importBatchId: l.importBatchId,
      intakeSource: l.intakeSource ?? null,
      verificationFailed: l.verificationFailed,
    };
  }

  versions(u: SessionUser, leaseId: string) {
    const t = tid(u);
    return this.tx.run(async (tx) => {
      const names = await nameMap(tx, t);
      return (await loadLease(tx, t, leaseId)).vs.map((v) => serVersion(v, names));
    });
  }

  update(u: SessionUser, leaseId: string, b: PatchDto) {
    const t = tid(u);
    return this.tx.run(async (tx) => {
      const { lease, vs } = await loadLease(tx, t, leaseId, true);
      const v = pendingOf(vs);
      if (!v || v.status === "in_review")
        throw leaseConflict(
          "This version is in review and can't be edited. Withdraw it first.",
        );
      if (v.createdBy !== u.id && !adminOf(u))
        throw leaseForbidden("Only the preparer can edit this draft.");
      if (b.lease && "currency" in b.lease && v.event !== "initial" && String(b.lease.currency ?? "").toUpperCase() !== lease.currency)
        throw leaseInvalid("The currency is fixed once a lease is approved.", "currency");
      const rev = await touch(tx, t, lease, b.rev);
      const lp: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(b.lease ?? {}))
        if ((LEASE_FIELDS as readonly string[]).includes(k))
          lp[k] = coerce(k, val);
      if (Object.keys(lp).length)
        await tenantScoped(tx, leases, t).update(
          lp as never,
          eq(leases.id, lease.id),
        );
      const pv = (b.version ?? {}) as Record<string, any>;
      const changed = VERSION_INPUTS.some(
        (k) =>
          k in pv &&
          JSON.stringify(pv[k]) !== JSON.stringify(versionValue(v, k)),
      );
      const set: Partial<VersionRow> = {};
      if ("terms" in pv) set.terms = pv.terms;
      if ("assessment" in pv) set.assessment = pv.assessment;
      if ("rate" in pv) set.rate = pv.rate;
      if ("reason" in pv) set.reason = pv.reason || "";
      if ("effectiveDate" in pv && v.event !== "initial")
        set.effectiveDate = isIsoDate(pv.effectiveDate)
          ? pv.effectiveDate
          : null;
      if ("scopeDecrease" in pv)
        set.scopeDecrease = decOrNull(pv.scopeDecrease);
      if ("terminationPenalty" in pv)
        set.terminationPenalty = decOrNull(pv.terminationPenalty);
      if (changed) Object.assign(set, CALC_RESET); // unchanged autosaves keep the calculation
      const terms = (set.terms ?? v.terms) as Record<string, unknown>;
      if (v.event === "initial" && isIsoDate(terms.commencementDate))
        set.effectiveDate = terms.commencementDate as string;
      if (v.status === "returned") set.status = "draft";
      if (Object.keys(set).length)
        await tenantScoped(tx, leaseVersions, t).update(
          set,
          eq(leaseVersions.id, v.id),
        );
      return { rev };
    });
  }

  discard(u: SessionUser, leaseId: string) {
    const t = tid(u);
    return this.tx.run(async (tx) => {
      const { lease, vs } = await loadLease(tx, t, leaseId, true);
      const v = pendingOf(vs);
      if (!v || v.status === "in_review")
        throw leaseInvalid("Only drafts can be discarded.");
      if (v.createdBy !== u.id && !adminOf(u))
        throw leaseForbidden("Only the preparer can discard this draft.");
      if (chainOf(vs).length) {
        await tenantScoped(tx, leaseVersions, t).delete(
          eq(leaseVersions.id, v.id),
        );
        await touch(tx, t, lease, null);
        await audit(
          tx,
          this.audit,
          "lease.discard_change",
          "leases.lease",
          lease.id,
          { code: lease.code, n: v.n },
        );
      } else {
        await tenantScoped(tx, leases, t).delete(eq(leases.id, lease.id));
        await audit(tx, this.audit, "lease.discard", "leases.lease", lease.id, {
          code: lease.code,
        });
      }
      return { ok: true as const };
    });
  }

  // ─── Calculate (Python, awaited), rate, duplicates ───────────────────────

  /** Python validates + computes the pending version and stores calc_* (mode "version"); its first error is a field error. */
  calculate(u: SessionUser, leaseId: string, rev: number) {
    need.prepare(u);
    const t = tid(u);
    return (async () => {
      const v = await this.tx.run(async (tx) => {
        const { lease, vs } = await loadLease(tx, t, leaseId);
        nextRev(lease, rev); // fail fast on a stale editor before spending engine time
        const p = pendingOf(vs);
        if (!p) throw leaseInvalid("Nothing to calculate.");
        return p;
      });
      const r = await this.py.run("leases.calculate", { tenantId: t, leaseId, versionId: v.id, mode: "version", requestedBy: u.id });
      raiseEngineErrors(r.errors);
      return this.tx.run(async (tx) => {
        const { lease } = await loadLease(tx, t, leaseId, true);
        const nr = await touch(tx, t, lease, rev);
        await audit(tx, this.audit, "lease.calculate", "leases.lease", lease.id, { n: v.n, liability: r.liability, rou: r.rou, checksOk: r.checksOk });
        return { rev: nr, versionId: v.id, liability: r.liability, rou: r.rou, checksOk: r.checksOk, computation: r.computation };
      });
    })();
  }

  suggestedRate(u: SessionUser, leaseId: string, start: string, end: string) {
    const t = tid(u);
    if (!isIsoDate(start) || !isIsoDate(end))
      throw leaseInvalid("Pick the commencement and end dates first.");
    return this.tx.run(async (tx) => {
      const { lease } = await loadLease(tx, t, leaseId);
      const curves = await setupVersions(tx, t, "curves");
      const curve = inForce(
        curves.map((c) => ({ ...c, effectiveFrom: String(c.effectiveFrom) })),
        start,
      );
      const yrs = termYears(start, end);
      return {
        value: curve
          ? await this.curveRate(
              tx,
              (
                curve.data as {
                  points?: {
                    currency: string;
                    termYears: number;
                    rate: string;
                  }[];
                }
              ).points ?? [],
              lease.currency,
              yrs,
            )
          : "",
        source: "curve" as const,
        curveVersion: curve?.version ?? null,
        termYears: yrs,
      };
    });
  }

  /** Linear interpolation on the currency's points, flat beyond the ends (common.curve_rate); Postgres numeric does the maths. */
  private async curveRate(
    tx: Tx,
    points: { currency: string; termYears: number; rate: string }[],
    currency: string,
    yrs: number,
  ) {
    const pts = points
      .filter((p) => p.currency === currency)
      .sort((a, b) => a.termYears - b.termYears);
    if (!pts.length) return "";
    if (yrs <= pts[0].termYears) return String(pts[0].rate);
    if (yrs >= pts[pts.length - 1].termYears)
      return String(pts[pts.length - 1].rate);
    const i = pts.findIndex((p) => p.termYears >= yrs),
      a = pts[i - 1],
      b = pts[i];
    const [r] = await rows<{ v: string }>(
      tx,
      sql`select trim_scale(round(${a.rate}::numeric + (${b.rate}::numeric - ${a.rate}::numeric) * ((${String(yrs)}::numeric - ${String(a.termYears)}::numeric) / (${String(b.termYears)}::numeric - ${String(a.termYears)}::numeric)), 6))::text as v`,
    );
    return r.v;
  }

  rateOverride(u: SessionUser, leaseId: string, b: RateOverrideDto) {
    need.prepare(u);
    if (!b.reason.trim())
      throw leaseInvalid(
        "Explain why the curve rate isn't used.",
        "rateReason",
      );
    if (!(Number(b.value) > 0 && Number(b.value) <= 0.4))
      throw leaseInvalid("Rate must be between 0% and 40%.", "rate");
    const t = tid(u);
    return this.tx.run(async (tx) => {
      const { lease, vs } = await loadLease(tx, t, leaseId, true);
      const v = pendingOf(vs);
      if (!v || v.status === "in_review")
        throw leaseConflict(
          "This version is in review and can't be edited. Withdraw it first.",
        );
      if (v.createdBy !== u.id && !adminOf(u))
        throw leaseForbidden("Only the preparer can edit this draft.");
      const old = (v.rate ?? {}) as Record<string, unknown>;
      // an unchanged override (wizard autosave) is not a new decision: no write, no audit row
      if (old.value === b.value && old.source === b.source && old.reason === b.reason.trim()) { nextRev(lease, b.rev); return { rev: lease.rev }; }
      const rev = await touch(tx, t, lease, b.rev);
      const rate = {
        ...(v.rate as Record<string, unknown>),
        value: b.value,
        source: b.source,
        reason: b.reason.trim(),
      };
      await tenantScoped(tx, leaseVersions, t).update(
        {
          rate,
          ...CALC_RESET,
          ...(v.status === "returned" && { status: "draft" }),
        },
        eq(leaseVersions.id, v.id),
      );
      await audit(
        tx,
        this.audit,
        "lease.rate_override",
        "leases.lease",
        lease.id,
        { n: v.n, rate },
        b.reason,
      );
      return { rev };
    });
  }

  duplicates(u: SessionUser, leaseId: string) {
    const t = tid(u);
    return this.tx.run(async (tx) => {
      const { lease, vs } = await loadLease(tx, t, leaseId);
      const v = pendingOf(vs) ?? vs[0];
      const { commencementDate: a, endDate: b } = (v?.terms ?? {}) as Record<
        string,
        string
      >;
      if (!a || !b) return [];
      const others = await tenantScoped(tx, leases, t).select(
        and(
          ne(leases.id, lease.id),
          eq(leases.counterpartyId, lease.counterpartyId),
          eq(leases.location, lease.location),
        ),
      );
      if (!others.length) return [];
      const ovs = await tenantScoped(tx, leaseVersions, t)
        .select(
          inArray(
            leaseVersions.leaseId,
            others.map((o) => o.id),
          ),
        )
        .orderBy(asc(leaseVersions.n));
      return others
        .filter((o) => {
          const mine = ovs.filter((x) => x.leaseId === o.id),
            ov = chainOf(mine)[0] ?? mine[0];
          const ot = (ov?.terms ?? {}) as Record<string, string>;
          return (ot.commencementDate ?? "") <= b && (ot.endDate ?? "") >= a;
        })
        .map((o) => ({ id: o.id, code: o.code, name: o.name }));
    });
  }

  // ─── Maker-checker ───────────────────────────────────────────────────────

  submit(
    u: SessionUser,
    leaseId: string,
    rev: number,
    approverId: string,
    note: string,
  ) {
    need.prepare(u);
    const t = tid(u);
    return this.tx.run(async (tx) => ({
      rev: await this.submitIn(tx, u, t, leaseId, rev, approverId, note),
    }));
  }

  /** Register bulk Submit: every selected draft to one reviewer; each lease in its own tx so one stale row doesn't block the rest. */
  async bulkSubmit(u: SessionUser, items: { id: string; rev: number }[], approverId: string, note: string) {
    need.prepare(u);
    const t = tid(u);
    if (approverId === u.id) throw leaseForbidden("You can't approve your own lease. Choose someone else.");
    if (!(await this.tx.run(async (tx) => (await approverIds(tx, t)).has(approverId)))) throw leaseInvalid("Choose a reviewer or administrator.", "approver");
    const submitted: { id: string; rev: number }[] = [], failed: { id: string; message: string }[] = [];
    for (const it of items)
      try {
        submitted.push({ id: it.id, rev: await this.tx.run((tx) => this.submitIn(tx, u, t, it.id, it.rev, approverId, note)) });
      } catch (e) {
        if (!(e instanceof AppError)) throw e;
        failed.push({ id: it.id, message: e.message });
      }
    return { submitted, failed };
  }

  private async submitIn(
    tx: Tx,
    u: SessionUser,
    t: string,
    leaseId: string,
    rev: number,
    approverId: string,
    note: string,
  ) {
    const { lease, vs } = await loadLease(tx, t, leaseId, true);
    const v = pendingOf(vs);
    if (!v || !["draft", "returned"].includes(v.status))
      throw leaseInvalid("There's no draft to submit.");
    if (!v.calcAt) throw leaseInvalid("Calculate before submitting.");
    if (!v.calcChecksOk)
      throw leaseInvalid("Integrity checks must pass before submitting.");
    if (approverId === u.id)
      throw leaseForbidden(
        "You can't approve your own lease. Choose someone else.",
      );
    if (!(await approverIds(tx, t)).has(approverId))
      throw leaseInvalid("Choose a reviewer or administrator.", "approver");
    const r = await touch(tx, t, lease, rev);
    const at = new Date();
    await tenantScoped(tx, leaseVersions, t).update(
      {
        status: "in_review",
        submittedBy: u.id,
        submittedAt: at,
        approverId,
        comments: [
          ...((v.comments as unknown[]) ?? []),
          {
            id: newId(),
            by: u.id,
            at: at.toISOString(),
            text: note || "Submitted for review",
            kind: "submit",
          },
        ],
      },
      eq(leaseVersions.id, v.id),
    );
    await notify(
      tx,
      this.outbox,
      t,
      approverId,
      `${lease.code} needs your review`,
      `${lease.name} · v${v.n} ${v.event === "initial" ? "new lease" : v.event}`,
      `/leases/${lease.id}`,
    );
    await audit(tx, this.audit, "lease.submit", "leases.lease", lease.id, {
      code: lease.code,
      n: v.n,
      approverId,
    });
    return r;
  }

  withdraw(u: SessionUser, leaseId: string, rev: number) {
    const t = tid(u);
    return this.tx.run(async (tx) => {
      const { lease, vs } = await loadLease(tx, t, leaseId, true);
      const v = pendingOf(vs);
      if (!v || v.status !== "in_review")
        throw leaseInvalid("Nothing in review to withdraw.");
      if (v.submittedBy !== u.id && !adminOf(u))
        throw leaseForbidden("Only the submitter can withdraw.");
      const r = await touch(tx, t, lease, rev);
      await tenantScoped(tx, leaseVersions, t).update(
        {
          status: "draft",
          comments: [
            ...((v.comments as unknown[]) ?? []),
            {
              id: newId(),
              by: u.id,
              at: new Date().toISOString(),
              text: "Withdrawn from review",
              kind: "withdraw",
            },
          ],
        },
        eq(leaseVersions.id, v.id),
      );
      await audit(tx, this.audit, "lease.withdraw", "leases.lease", lease.id, {
        code: lease.code,
        n: v.n,
      });
      return { rev: r };
    });
  }

  decide(
    u: SessionUser,
    leaseId: string,
    rev: number,
    approve: boolean,
    text: string,
    field?: string | null,
  ) {
    need.review(u);
    const t = tid(u);
    return this.tx.run(async (tx) => {
      const { lease, vs } = await loadLease(tx, t, leaseId, true);
      const v = pendingOf(vs);
      if (!v || v.status !== "in_review")
        throw leaseConflict("This version is no longer in review.");
      if (!canDecideVersion(u.id, v))
        throw leaseForbidden(
          "You prepared this version, so you can't approve or return it.",
        );
      if (!approve && !text.trim())
        throw leaseInvalid("Say what needs to change.", "comment");
      const r = await touch(tx, t, lease, rev);
      const at = new Date();
      await tenantScoped(tx, leaseVersions, t).update(
        {
          decidedBy: u.id,
          decidedAt: at,
          status: approve ? "approved" : "returned",
          ...(approve &&
            v.event === "initial" && {
              effectiveDate: (v.terms as Record<string, string>)
                .commencementDate,
            }),
          comments: [
            ...((v.comments as unknown[]) ?? []),
            {
              id: newId(),
              by: u.id,
              at: at.toISOString(),
              text: text || "Approved",
              field: field ?? null,
              kind: approve ? "approve" : "return",
            },
          ],
        },
        eq(leaseVersions.id, v.id),
      );
      // active_leases quota: a lease goes on the books with its initial version and comes off with an approved termination
      if (approve && (v.event === "initial" || v.event === "termination"))
        await bumpUsage(tx, t, "leases", v.event === "initial" ? 1 : -1);
      // An uploaded change that waited for this lease can now be sent for approval: tell whoever uploaded it.
      if (approve && v.event === "initial") {
        const freed = await tenantScoped(tx, leaseImportRows, t).update({ status: "ready", message: null },
          and(eq(leaseImportRows.leaseId, lease.id), eq(leaseImportRows.action, "amend"), eq(leaseImportRows.status, "waiting"))).returning();
        const batchIds = [...new Set(freed.map((r) => r.batchId))];
        for (const bt of batchIds.length ? await tenantScoped(tx, leaseImportBatches, t).select(inArray(leaseImportBatches.id, batchIds)) : [])
          await notify(tx, this.outbox, t, bt.createdBy, `${lease.code} approved: a change is ready`,
            `The change uploaded with it in ${bt.code} can be sent for approval now.`, `/leases/add?batch=${bt.code}`);
      }
      // books are recomputed server-side from the stored chain (never the stored calc): Python leases.calculate on an approved version
      if (approve)
        await this.outbox.add(tx, {
          type: "leases.calculate",
          payload: {
            tenantId: t,
            leaseId: lease.id,
            versionId: v.id,
            mode: "books",
            requestedBy: u.id,
          },
        });
      await notify(
        tx,
        this.outbox,
        t,
        v.submittedBy ?? v.createdBy,
        `${lease.code} ${approve ? "approved" : "returned"}`,
        approve ? `v${v.n} is now on the books.` : text,
        `/leases/${lease.id}`,
      );
      await audit(
        tx,
        this.audit,
        approve ? "lease.approve" : "lease.return",
        "leases.lease",
        lease.id,
        { code: lease.code, n: v.n },
        text,
      );
      return { rev: r };
    });
  }

  // ─── Inflation (CPI) update across leases ──────────────────────────────────

  /** Active leases, on the balance sheet or expensed, with their rent steps and, where intake recorded it, the index and base they follow. */
  cpiLeases(u: SessionUser) {
    const t = tid(u);
    return this.tx.run(async (tx) => {
      const [ls, vs, cps, lines] = [
        await tenantScoped(tx, leases, t).select().orderBy(asc(leases.code)),
        await tenantScoped(tx, leaseVersions, t).select().orderBy(asc(leaseVersions.n)),
        await tenantScoped(tx, leaseCounterparties, t).select(),
        await tenantScoped(tx, leasePaymentLines, t).select(eq(leasePaymentLines.kind, "index_linked")),
      ];
      const cp = new Map(cps.map((c) => [c.id, c.name]));
      const byLease = new Map<string, VersionRow[]>();
      for (const v of vs) byLease.set(v.leaseId, [...(byLease.get(v.leaseId) ?? []), v]);
      const now = today();
      return ls.flatMap((l) => {
        const lv = byLease.get(l.id) ?? [], ch = chainOf(lv), last = ch[ch.length - 1];
        const terms = (last?.terms ?? {}) as { endDate?: string; paymentRule?: { amount?: string; frequency?: string; amountSteps?: { from: string; amount: string }[] } };
        if (!last || last.event === "termination" || (terms.endDate && terms.endDate < now) || !terms.paymentRule?.amount) return [];
        const ids = new Set(lv.map((v) => v.id)), line = lines.find((x) => ids.has(x.versionId));
        const updates = ch.filter((v) => v.event === "index");
        return [{
          id: l.id, code: l.code, name: l.name, counterparty: cp.get(l.counterpartyId) ?? "", rev: l.rev, currency: l.currency,
          frequency: terms.paymentRule.frequency ?? null, steps: terms.paymentRule.amountSteps ?? [], baseAmount: terms.paymentRule.amount ?? null,
          endDate: terms.endDate ?? null, linked: !!line, indexName: line?.indexName ?? null, indexBase: line?.indexBase ?? null,
          baseRent: line ? String(line.amount) : null, lastUpdate: updates.length ? String(updates[updates.length - 1].effectiveDate) : null, pending: !!pendingOf(lv),
        }];
      });
    });
  }

  /** One CPI update for many leases: an index event per lease, each to the same reviewer; one stale lease doesn't stop the rest. */
  async cpiUpdate(u: SessionUser, b: { effectiveDate: string; reason: string; approverId: string; items: { id: string; rev: number; newAmount: string }[] }) {
    need.prepare(u);
    const t = tid(u);
    if (!isIsoDate(b.effectiveDate)) throw leaseInvalid("Choose the date the new rents apply from.", "effectiveDate");
    if (b.approverId === u.id) throw leaseForbidden("You can't approve your own change. Choose someone else.");
    if (!(await this.tx.run(async (tx) => (await approverIds(tx, t)).has(b.approverId)))) throw leaseInvalid("Choose a reviewer or administrator.", "approver");
    const submitted: { id: string; rev: number }[] = [], failed: { id: string; message: string }[] = [];
    for (const it of b.items)
      try {
        const r = await this.addEvent(u, it.id, { rev: it.rev, event: "index", effectiveDate: b.effectiveDate, reason: b.reason, newAmount: it.newAmount }, b.approverId);
        submitted.push({ id: it.id, rev: r.rev });
      } catch (e) {
        if (!(e instanceof AppError)) throw e;
        failed.push({ id: it.id, message: e.message });
      }
    return { submitted, failed };
  }

  // ─── Events: preview (Python, nothing saved) then create + calculate + submit ─

  previewEvent(u: SessionUser, leaseId: string, ev: EventDto) {
    need.prepare(u);
    const t = tid(u);
    return (async () => {
      await this.tx.run((tx) => loadLease(tx, t, leaseId));
      const { rev: _rev, ...event } = ev;
      const r = await this.py.run("leases.event_preview", { tenantId: t, leaseId, event, requestedBy: u.id });
      raiseEngineErrors(r.errors);
      return { ok: r.ok, segment: r.segment, journals: r.journals, sublease: r.sublease ?? null, expense: (r.expense ?? null) as { before: string; after: string; endDate: string; loanReleased?: string } | null, impairment: r.impairment ?? null, slbEnd: r.slbEnd ?? null };
    })();
  }

  /**
   * start_event + submit (router "POST /events"): Python builds the version (`draft`), we insert it, Python stores its calc_*,
   * then it goes to the chosen reviewer. A failed calculation leaves the draft for the preparer to fix or discard.
   */
  addEvent(u: SessionUser, leaseId: string, ev: EventDto, approverId: string) {
    need.prepare(u);
    const t = tid(u);
    if (approverId === u.id) throw leaseForbidden("You can't approve your own lease. Choose someone else.");
    return (async () => {
      const { rev, ...event } = ev;
      await this.tx.run(async (tx) => {
        const { lease, vs } = await loadLease(tx, t, leaseId);
        nextRev(lease, rev);
        if (pendingOf(vs)) throw leaseConflict("A change is already pending on this lease. Approve or withdraw it first.");
      });
      const p = await this.py.run("leases.event_preview", { tenantId: t, leaseId, event, requestedBy: u.id });
      raiseEngineErrors(p.errors);
      const d = p.draft as Record<string, any>;
      const { versionId, rev1 } = await this.tx.run(async (tx) => {
        const { lease, vs } = await loadLease(tx, t, leaseId, true);
        if (pendingOf(vs)) throw leaseConflict("A change is already pending on this lease. Approve or withdraw it first.");
        const rev1 = await touch(tx, t, lease, rev);
        const id = newId();
        await tenantScoped(tx, leaseVersions, t).insert({
          id, leaseId, n: Number(d.n), status: "draft", event: d.event, effectiveDate: d.effectiveDate, reason: d.reason ?? "", terms: d.terms, assessment: d.assessment, rate: d.rate,
          scopeDecrease: d.scopeDecrease ?? null, terminationPenalty: d.terminationPenalty ?? null, comments: [], createdBy: u.id,
        });
        await audit(tx, this.audit, "lease.event", "leases.lease", lease.id, { code: lease.code, n: d.n, event: d.event });
        return { versionId: id, rev1 };
      });
      const c = await this.py.run("leases.calculate", { tenantId: t, leaseId, versionId, mode: "version", requestedBy: u.id });
      raiseEngineErrors(c.errors);
      return this.submit(u, leaseId, rev1, approverId, ev.reason);
    })();
  }

  // ─── Schedule + audit (detail tabs) ──────────────────────────────────────

  /** Monthly + annual (by FY) schedule and journals from the books (Python leases.report "lease_schedule"). */
  schedule(u: SessionUser, leaseId: string) {
    const t = tid(u);
    return (async () => {
      await this.tx.run((tx) => loadLease(tx, t, leaseId));
      return (await this.py.run("leases.report", { tenantId: t, reportKind: "lease_schedule", period: null, leaseId, requestedBy: u.id })).data ?? { exempt: null, engineVersion: null, computedAt: null, monthly: [], annual: [], journals: [] };
    })();
  }

  leaseAudit(u: SessionUser, leaseId: string) {
    const t = tid(u);
    return this.tx.run(async (tx) => {
      const { lease } = await loadLease(tx, t, leaseId);
      const ms = new Map((await members(tx, t)).map((m) => [m.id, m]));
      const rs = await tx
        .select()
        .from(auditLogs)
        .where(
          and(eq(auditLogs.tenantId, t), eq(auditLogs.resourceId, lease.id)),
        )
        .orderBy(desc(auditLogs.createdAt))
        .limit(200);
      return rs.map((a) => {
        const m = a.actorId ? ms.get(a.actorId) : undefined,
          d = (a.details ?? {}) as { reason?: string };
        return {
          at: iso(a.createdAt)!,
          actorId: a.actorId,
          actor: m?.name ?? "Someone",
          initials: m?.initials ?? "?",
          action: ACTION_LABEL[a.action] ?? a.action,
          object: d.reason ? `“${d.reason}”` : lease.code,
          service: "Leases" as const,
        };
      });
    });
  }

  // ─── Documents (presigned) ───────────────────────────────────────────────

  presignDoc(u: SessionUser, leaseId: string, f: z.infer<typeof UploadIn>) {
    need.prepare(u);
    const t = tid(u);
    if (!DOC_TYPES.has(f.contentType))
      throw leaseInvalid(`${f.name}: upload a PDF or an image.`);
    return this.tx.run(async (tx) => {
      const { lease } = await loadLease(tx, t, leaseId);
      const dup = await this.docDup(tx, t, f.sha256);
      if (dup)
        throw leaseConflict(
          `This exact file is already attached to ${dup.code}${dup.id === lease.id ? "" : ` (${dup.name})`}.`,
        );
      return presignUpload(
        tx,
        this.storage,
        t,
        u.id,
        "lease-doc",
        storageKey(t, `leases/${lease.id}`, f.name),
        f,
      );
    });
  }

  private async docDup(tx: Tx, t: string, sha: string) {
    const [d] = await tx
      .select({ id: leases.id, code: leases.code, name: leases.name })
      .from(leaseDocuments)
      .innerJoin(leases, eq(leases.id, leaseDocuments.leaseId))
      .where(
        and(eq(leaseDocuments.tenantId, t), eq(leaseDocuments.sha256, sha)),
      );
    return d;
  }

  completeDoc(u: SessionUser, leaseId: string, c: z.infer<typeof CompleteIn>) {
    need.prepare(u);
    const t = tid(u);
    return this.tx.run(async (tx) => {
      const { lease, vs } = await loadLease(tx, t, leaseId, true);
      const f = await completeUpload(tx, this.storage, t, "lease-doc", c);
      if (!f.key.startsWith(`t/${t}/leases/${lease.id}/`))
        throw leaseNotFound("Upload not found.");
      // shortcut: sha256 is the browser's; re-hash server side (worker) when documents become evidence for audits
      const dup = await this.docDup(tx, t, f.sha256!);
      if (dup)
        throw leaseConflict(
          `This exact file is already attached to ${dup.code}${dup.id === lease.id ? "" : ` (${dup.name})`}.`,
        );
      const [has] = await tenantScoped(tx, leaseDocuments, t)
        .select(eq(leaseDocuments.leaseId, lease.id))
        .limit(1);
      const id = newId();
      await tenantScoped(tx, leaseDocuments, t).insert({
        id,
        leaseId: lease.id,
        versionN: vs.length,
        name: f.filename ?? "document",
        size: f.size ?? 0,
        contentType: f.contentType ?? "",
        sha256: f.sha256!,
        kind: has ? "amendment" : "contract",
        storageKey: f.key,
        uploadedBy: u.id,
      });
      const rev = await touch(tx, t, lease, null);
      await audit(tx, this.audit, "lease.doc", "leases.lease", lease.id, {
        doc: id,
        name: f.filename,
      });
      return { id, sha256: f.sha256!, rev };
    });
  }

  docUrl(u: SessionUser, leaseId: string, docId: string) {
    const t = tid(u);
    return this.tx.run(async (tx) => {
      const [d] = await tenantScoped(tx, leaseDocuments, t).select(
        and(eq(leaseDocuments.leaseId, leaseId), eq(leaseDocuments.id, docId)),
      );
      if (!d) throw leaseNotFound("Document not found.");
      return { url: await this.storage.presignGet(d.storageKey, d.name) };
    });
  }

  deleteDoc(u: SessionUser, leaseId: string, docId: string) {
    need.prepare(u);
    const t = tid(u);
    return this.tx.run(async (tx) => {
      const { lease, vs } = await loadLease(tx, t, leaseId, true);
      const [d] = await tenantScoped(tx, leaseDocuments, t).select(
        and(eq(leaseDocuments.leaseId, leaseId), eq(leaseDocuments.id, docId)),
      );
      if (!d) throw leaseNotFound("Document not found.");
      if (vs.some((v) => v.status === "approved" && v.n === d.versionN))
        throw leaseInvalid("Documents on approved versions can't be removed.");
      await tenantScoped(tx, leaseDocuments, t).delete(
        eq(leaseDocuments.id, d.id),
      );
      await tx
        .update(files)
        .set({ status: "deleted", updatedAt: new Date() })
        .where(and(eq(files.tenantId, t), eq(files.key, d.storageKey)));
      const rev = await touch(tx, t, lease, null);
      await audit(
        tx,
        this.audit,
        "lease.doc_delete",
        "leases.lease",
        lease.id,
        { doc: d.id, name: d.name },
      );
      await this.storage.delete(d.storageKey); // last: the tx can still roll back the row if S3 refuses
      return { rev };
    });
  }
}

// shortcut: the share flag rides in the saved query string (lease_saved_views has no `shared` column), move to the column once SCHEMA_REQUESTS lands
const isShared = (query: string) => new URLSearchParams(query).get("shared") === "1";
const stripShared = (query: string) => { const p = new URLSearchParams(query); p.delete("shared"); return p.toString(); };
const withShared = (query: string) => { const p = new URLSearchParams(query); p.set("shared", "1"); return p.toString(); };
