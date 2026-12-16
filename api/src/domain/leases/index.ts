// Lease + version state machine, maker-checker, close step and period lock rules (phase 4, agent N3).
// Ported 1:1 from komputy_server apps/leases/{service,close,common}.py. No money arithmetic here: decimals stay strings.
import { can, type Principal } from "@/domain/auth/policy";

export const ASSET_CLASSES = [
  "property",
  "vehicles",
  "equipment",
  "it",
  "land",
] as const;
export const ASSET_LABELS: Record<string, string> = {
  property: "Property",
  vehicles: "Vehicles",
  equipment: "Equipment",
  it: "IT equipment",
  land: "Land",
};
export const PENDING = ["draft", "in_review", "returned"] as const;
export const STEPS = [
  "cutoff",
  "rates",
  "events",
  "generate",
  "matching",
  "reconcile",
  "approve",
  "post",
] as const;
export const SETUP_KINDS = ["policies", "curves", "gl", "fx"] as const;
export const EVENTS = ["index", "term", "modification", "termination", "sublease", "sublease_end", "impairment"] as const;
export const RESOLUTIONS = [
  "accrue",
  "event",
  "not_lease",
  "accepted",
  "variable",
] as const;
export type SetupKind = (typeof SETUP_KINDS)[number];
export type Step = {
  id: string;
  status: "todo" | "locked" | "done" | "warning";
  doneBy?: string | null;
  doneAt?: string | null;
  note?: string;
};

/** Original engine role vocabulary, from the new per-service roles (policy.ts is the authority). */
export type LegacyRole =
  "administrator" | "analyst" | "reviewer" | "poster" | "viewer";
export function legacyRole(p: Principal): LegacyRole {
  if (p.workspaceRole === "owner" || p.workspaceRole === "admin")
    return "administrator";
  return (
    (
      { preparer: "analyst", reviewer: "reviewer", poster: "poster" } as Record<
        string,
        LegacyRole
      >
    )[p.services.leases] ?? "viewer"
  );
}
export const isAdmin = (p: Principal) => legacyRole(p) === "administrator";
export const canPrepare = (p: Principal) => can(p, "leases.prepare");
export const canReview = (p: Principal) => can(p, "leases.review");
export const canPost = (p: Principal) => can(p, "leases.post");
/** Approver pool for submissions: reviewers, posters, workspace admins. */
export const isApproverRole = (r: LegacyRole) =>
  r === "reviewer" || r === "poster" || r === "administrator";

// ─── Dates (string ISO, same as engine dates.py) ───────────────────────────

export function isIsoDate(s: unknown): s is string {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}
export const isMonthKey = (k: unknown): k is string =>
  typeof k === "string" && k.length === 7 && isIsoDate(`${k}-01`);
const ymd = (s: string) => s.split("-").map(Number) as [number, number, number];
const dim = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate(); // m is 1-based
export const monthEnd = (key: string) => {
  const [y, m] = ymd(`${key}-01`);
  return `${key}-${String(dim(y, m)).padStart(2, "0")}`;
};
export function addMonths(d: string, n: number, anchorDay?: number) {
  const [y, m, day] = ymd(d);
  const total = y * 12 + (m - 1) + n,
    ny = Math.floor(total / 12),
    nm = (total % 12) + 1;
  return `${ny}-${String(nm).padStart(2, "0")}-${String(Math.min(anchorDay ?? day, dim(ny, nm))).padStart(2, "0")}`;
}
export const nextMonthKey = (key: string) =>
  addMonths(`${key}-01`, 1).slice(0, 7);
export const addDays = (d: string, n: number) =>
  new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000)
    .toISOString()
    .slice(0, 10);
const daysBetween = (a: string, b: string) =>
  Math.round(
    (Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000,
  );
/** Fractional months (engine months_between). Float is fine: the original rounds term years to 2 dp as a float too. */
export function monthsBetween(a: string, b: string): number {
  if (b < a) return -monthsBetween(b, a);
  const day = ymd(a)[2],
    [ay, am] = ymd(a),
    [by, bm] = ymd(b);
  let k = (by - ay) * 12 + (bm - am);
  if (addMonths(a, k, day) > b) k -= 1;
  const frm = addMonths(a, k, day),
    to = addMonths(a, k + 1, day);
  return k + daysBetween(frm, b) / daysBetween(frm, to);
}
export const termYears = (from: string, endDate: string) =>
  Math.round((monthsBetween(from, addDays(endDate, 1)) / 12) * 100) / 100;

// ─── Versions ──────────────────────────────────────────────────────────────

export type VersionLike = {
  n: number;
  status: string;
  event: string;
  effectiveDate: string | null;
  reason: string;
  createdBy: string;
  submittedBy: string | null;
  terms: Record<string, any>;
  assessment: Record<string, any>;
  rate: Record<string, any>;
  scopeDecrease: string | null;
  calcAt: Date | null;
  calcChecksOk: boolean | null;
};
export const chainOf = <V extends { status: string; n: number }>(vs: V[]) =>
  vs.filter((v) => v.status === "approved").sort((a, b) => a.n - b.n);
export const pendingOf = <V extends { status: string }>(vs: V[]) =>
  vs.find((v) => (PENDING as readonly string[]).includes(v.status));
export const isExempt = (v?: { assessment: unknown } | null) =>
  !!v && !["none", null, undefined].includes((v.assessment as { exemption?: string | null } | null)?.exemption);

/** Register status for the redesigned UI (draft | submitted | approved | modified | expiring | terminated). */
export function registerStatus(
  vs: VersionLike[],
  today: string,
): "draft" | "submitted" | "approved" | "modified" | "expiring" | "terminated" {
  const ch = chainOf(vs),
    p = pendingOf(vs);
  if (!ch.length) return p?.status === "in_review" ? "submitted" : "draft";
  if (p?.status === "in_review") return "submitted";
  const last = ch[ch.length - 1];
  const end = String(last.terms?.endDate ?? "");
  if (last.event === "termination" || (end && end < today)) return "terminated";
  if (end && end <= addMonths(today, 12)) return "expiring";
  return ch.length > 1 ? "modified" : "approved";
}

/** Maker-checker: whoever prepared or submitted a version can't decide it. */
export const canDecideVersion = (
  userId: string,
  v: { createdBy: string; submittedBy: string | null },
) => userId !== v.createdBy && userId !== v.submittedBy;

// ─── Setup ─────────────────────────────────────────────────────────────────

export const isDecimal = (v: unknown) =>
  typeof v === "string"
    ? /^-?\d+(\.\d+)?$/.test(v.trim())
    : typeof v === "number" && Number.isFinite(v);
/** Normalised decimal string (no arithmetic): "0012.50" stays exact as given, numbers via String(). */
export const decStr = (v: unknown) =>
  v === null || v === undefined || v === "" ? "0" : String(v).trim();

/** In force on a date: latest approved effective on/before it, else the first approved one (common.in_force). */
export function inForce<
  V extends { status: string; effectiveFrom: string; version: number },
>(vs: V[], on: string): V | undefined {
  const ok = vs
    .filter((v) => v.status === "approved")
    .sort((a, b) => a.version - b.version);
  const eff = ok.filter((v) => v.effectiveFrom <= on);
  return eff[eff.length - 1] ?? ok[0];
}

// ─── Close ─────────────────────────────────────────────────────────────────

export const initialSteps = (): Step[] =>
  STEPS.map((id, i) => ({ id, status: i === 0 ? "todo" : "locked" }));

/** Mark a manual step done (or warning) and unlock the next one (close.complete_step). */
export function completeStepState(
  steps: Step[],
  sid: string,
  by: string,
  at: string,
  note: string,
  warned: boolean,
): Step[] {
  const out = steps.map((s) => ({ ...s }));
  const i = STEPS.indexOf(sid as never);
  Object.assign(out[i], {
    status: warned ? "warning" : "done",
    doneBy: by,
    doneAt: at,
    note,
  });
  if (i + 1 < out.length && out[i + 1].status === "locked")
    out[i + 1].status = "todo";
  return out;
}

/** Steps whose checks are automatic: "Run month-end" completes them when they pass. */
/** Every month from `from` to `to` (YYYY-MM), inclusive. */
export function monthKeys(from: string, to: string): string[] {
  const out: string[] = [];
  for (let m = from; m <= to && out.length < 1200; m = nextMonthKey(m)) out.push(m);
  return out;
}

export const AUTO_STEPS = ["cutoff", "rates", "events", "matching", "reconcile"] as const;
export const RUN_STATES = ["generating", "warning", "blocked", "payments", "approval", "post", "lock", "locked"] as const;
export type RunState = (typeof RUN_STATES)[number];

/**
 * What "Run month-end" does at one step: skip it (done), complete it (its checks pass), queue the journals, or stop
 * for a person. A warning needs someone to accept it with a reason; unresolved payments need someone to say what was
 * paid; approval needs a second person; posting needs the ERP reference. `stale`: the draft batch no longer matches the
 * approved leases.
 */
export function runDecision(sid: string, status: string, issues: { errors: string[]; warnings: string[] } | null, stale = false): "skip" | "complete" | "generate" | RunState {
  const done = status === "done" || status === "warning";
  if (sid === "generate") return !done || stale ? "generate" : "skip";
  if (done) return "skip";
  if ((AUTO_STEPS as readonly string[]).includes(sid)) {
    if (issues?.errors.length) return sid === "matching" ? "payments" : "blocked";
    if (issues?.warnings.length) return "warning";
    return "complete";
  }
  return sid === "approve" ? "approval" : "post";
}

export const allStepsDoneExceptPost = (steps: Step[]) =>
  steps.every(
    (s) => s.id === "post" || s.status === "done" || s.status === "warning",
  );

/** Engine account labels (engine.ACCOUNT_LABELS), used in the ERP export. */
export const ACCOUNT_LABELS: Record<string, string> = {
  rou_cost: "Right of use asset: cost", rou_accdep: "Right of use asset: accumulated depreciation", lease_liability: "Lease liability",
  interest_expense: "Interest expense: leases", depreciation_expense: "Depreciation expense: ROU", cash_payable: "Cash / accounts payable",
  restoration_provision: "Restoration provision", idc_clearing: "Initial direct costs clearing", incentive_receivable: "Lease incentive received",
  modification_gain_loss: "Gain / loss on lease modification", lease_expense: "Lease expense (exempt leases)",
  slb_asset: "Asset sold in sale and leaseback (carrying amount)", slb_financing: "Sale and leaseback financing", slb_interest: "Interest expense: sale and leaseback financing", slb_gain: "Gain / loss on sale and leaseback", slb_deferred_gain: "Deferred gain on sale and leaseback", slb_deferred_loss: "Deferred loss on sale and leaseback",
  fx_gain_loss: "Exchange differences: leases", variable_lease_expense: "Variable lease expense (not in the liability)",
  sublease_receivable: "Net investment in subleases", sublease_accrued: "Sublease rent accrued (operating subleases)",
  sublease_cash: "Cash / accounts receivable: sublease rent", sublease_income: "Sublease income (operating subleases)",
  sublease_finance_income: "Finance income on subleases", sublease_gain_loss: "Gain / loss on finance subleases",
  impairment_loss: "Impairment of right of use assets",
};

/**
 * The text a journal batch's source checksum hashes: Python json.dumps({"books": [[lease_id, chain_checksum,
 * journals_checksum], ...], "fx": [setup version id, ...]}, sort_keys=True), byte for byte, so the worker's checksum
 * and the API's compare equal.
 */
export function sourceChecksumText(books: [string, string, string][], fx: string[]) {
  const q = JSON.stringify;
  return `{"books": [${books.map((b) => `[${b.map((x) => q(x)).join(", ")}]`).join(", ")}], "fx": [${fx.map((x) => q(x)).join(", ")}]}`;
}
