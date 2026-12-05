// ECL run lifecycle, wizard gates, quota and maker-checker rules (pure; ported from engine runs/{service,review,views}.py).
export type RunStatus =
  | "draft"
  | "validating"
  | "validated"
  | "needs_fixing"
  | "computing"
  | "needs_review"
  | "returned"
  | "signed_off"
  | "failed"
  | "archived"
  | "deleted"
  // legacy engine values that may still exist on imported rows
  | "queued"
  | "pd_running"
  | "lgd_running"
  | "ead_running"
  | "complete";
export type UiStatus =
  | "draft"
  | "validating"
  | "ready"
  | "computing"
  | "failed"
  | "needs-review"
  | "returned"
  | "signed-off"
  | "archived";
export type Kind = "PD" | "LGD" | "EAD";
export const KINDS: readonly Kind[] = ["PD", "LGD", "EAD"];
export type UploadLike = {
  kind: string;
  validationStatus: string | null;
  warningsAccepted: boolean;
};

export const COMPUTING: ReadonlySet<string> = new Set([
  "computing",
  "queued",
  "pd_running",
  "lgd_running",
  "ead_running",
]);
/** POST /compute/cancel: a queued run fails at once (the worker would wipe the flag on start); a running one gets a flag the worker reads between stages. */
export const cancelMode = (status: string): "now" | "flag" | null =>
  status === "queued" ? "now" : COMPUTING.has(status) ? "flag" : null;
export const COMPUTED: ReadonlySet<string> = new Set([
  "needs_review",
  "returned",
  "signed_off",
  "archived",
  "complete",
]);
/** Runs that use quota: anything that went to compute and didn't fail. */
export const QUOTA_STATUSES = [
  "computing",
  "queued",
  "pd_running",
  "lgd_running",
  "ead_running",
  "complete",
  "needs_review",
  "returned",
  "signed_off",
  "archived",
] as const;
/** Files can be (re)uploaded only before compute, or after a failure. */
export const UPLOADABLE: ReadonlySet<string> = new Set([
  "draft",
  "validating",
  "validated",
  "needs_fixing",
  "failed",
]);
export const EDITABLE: ReadonlySet<string> = new Set([
  "draft",
  "validating",
  "validated",
  "needs_fixing",
]);
const EXECUTABLE: ReadonlySet<string> = new Set([
  "draft",
  "validating",
  "validated",
  "needs_fixing",
  "failed",
]);

/** DB status → the one lifecycle the web shows (views.ui_status). */
/** Validation never changes run status (worker writes uploads + jobs); the wizard state is derived like views.ui_status. */
export function uiStatus(status: string, d: { validating?: boolean; ready?: boolean } = {}): UiStatus {
  if (COMPUTING.has(status)) return "computing";
  if (status === "draft" && d.validating) return "validating";
  if (status === "draft" && d.ready) return "ready";
  if (status === "complete" || status === "needs_review") return "needs-review";
  if (status === "signed_off") return "signed-off";
  if (status === "validated") return "ready";
  if (status === "needs_fixing" || status === "deleted") return "draft";
  return status as UiStatus;
}

/** UI filter token → DB statuses. */
export function statusFilter(token: string): string[] {
  const m: Record<string, string[]> = {
    computing: [...COMPUTING],
    "needs-review": ["needs_review", "complete"],
    "signed-off": ["signed_off"],
    ready: ["validated", "draft"],
    validating: ["validating", "draft"],
    draft: ["draft", "needs_fixing"],
    running: [...COMPUTING],
    success: [...COMPUTED],
  };
  return m[token] ?? [token.replace(/-/g, "_")];
}

const passed = (u: UploadLike) =>
  u.validationStatus === "ok" ||
  (u.validationStatus === "warn" && u.warningsAccepted);

/** Wizard step to resume at (1 setup, 2-4 PD/LGD/EAD, 5 review, 6 compute), views._step. */
export function wizardStep(uploads: UploadLike[]): number {
  for (const [i, k] of KINDS.entries()) {
    const mine = uploads.filter((u) => u.kind === k);
    if (!mine.length || !mine.every(passed)) return 2 + i;
  }
  return 6;
}
export const STEP_LABEL: Record<number, string> = {
  1: "Setup",
  2: "PD data",
  3: "LGD data",
  4: "EAD data",
  5: "Review",
  6: "Compute",
  7: "Results",
};

/** A changed file invalidates its own validation and every later one (LGD reads PD ids, EAD reads PD curve + LGD). */
export const kindsFrom = (k: Kind): Kind[] =>
  KINDS.slice(KINDS.indexOf(k)) as Kind[];

export type Refusal = { status: number; code: string; message: string };
const no = (status: number, code: string, message: string): Refusal => ({
  status,
  code,
  message,
});

export function canUpload(status: string, locked: boolean): Refusal | null {
  if (locked)
    return no(
      409,
      "run_locked",
      "This run is signed off and locked. Start a rerun to change anything.",
    );
  return UPLOADABLE.has(status)
    ? null
    : no(
        409,
        "run_not_uploadable",
        "Files can only be uploaded to draft or failed runs.",
      );
}

/** execute_run: what to do when the user presses Compute. */
export function computeDecision(
  run: {
    status: string;
    locked: boolean;
    progressStarted: boolean;
    idleMs: number;
  },
  uploads: UploadLike[],
): { dispatch: boolean } | Refusal {
  if (run.locked)
    return no(
      409,
      "run_locked",
      "This run is signed off and locked. Start a rerun to change anything.",
    );
  if (COMPUTING.has(run.status))
    return { dispatch: !run.progressStarted && run.idleMs > 2 * 60_000 }; // lost dispatch only
  if (!EXECUTABLE.has(run.status))
    return no(409, "run_not_executable", "Run is not in an executable state.");
  const missing = KINDS.filter((k) => !uploads.some((u) => u.kind === k));
  if (missing.length)
    return no(
      400,
      "missing_uploads",
      `Missing required uploads: ${missing.join(", ")}.`,
    );
  for (const u of uploads) {
    if (u.validationStatus !== "ok" && u.validationStatus !== "warn")
      return no(
        400,
        "validation_required",
        `Upload ${u.kind} has not passed validation.`,
      );
    if (u.validationStatus === "warn" && !u.warningsAccepted)
      return no(
        400,
        "warnings_not_accepted",
        "Accept validation warnings before executing.",
      );
  }
  return { dispatch: true };
}

export const progressStarted = (p: unknown) =>
  !!p &&
  typeof p === "object" &&
  ["pd", "lgd", "ead", "ecl"].some((s) =>
    ["running", "complete", "failed"].includes(
      String((p as Record<string, { status?: string }>)[s]?.status),
    ),
  );
export const defaultProgress = () =>
  Object.fromEntries(
    ["pd", "lgd", "ead", "ecl", "workbooks"].map((s) => [
      s,
      { status: "pending", pct: 0 },
    ]),
  );

/** Entitlement limit runs_month: computed runs this calendar month, sample runs and failures excluded. */
export function quotaRefusal(
  state: string,
  limit: number | null | undefined,
  used: number,
): Refusal | null {
  if (state !== "active" && state !== "trial")
    return no(
      403,
      "service_read_only",
      "ECL is read-only for this workspace. Ask your admin to restore access.",
    );
  if (limit && used >= limit)
    return no(
      409,
      "quota_exceeded",
      `Your workspace has used its ${limit} runs this month. Ask your admin to request more capacity.`,
    );
  return null;
}

// Review (review.py). Segregation of duties is policy.canApprove; roles are checked by @Route permissions.
export type Decision =
  "submit" | "return" | "resubmit" | "sign_off" | "archive";
const FROM: Record<Decision, string[]> = {
  submit: ["needs_review", "complete"],
  return: ["needs_review", "complete"],
  resubmit: ["returned"],
  sign_off: ["needs_review", "complete"],
  archive: ["signed_off"],
};
export const NEXT: Record<Decision, RunStatus> = {
  submit: "needs_review",
  return: "returned",
  resubmit: "needs_review",
  sign_off: "signed_off",
  archive: "archived",
};
const MSG: Record<Decision, string> = {
  submit: "Only computed runs awaiting review can be submitted.",
  return: "Only runs awaiting review can be returned.",
  resubmit: "Only returned runs can be resubmitted.",
  sign_off: "Only runs awaiting review can be signed off.",
  archive: "Only signed-off runs can be archived.",
};
export function reviewRefusal(
  d: Decision,
  status: string,
  makerId: string,
  actorId: string,
): Refusal | null {
  if (!FROM[d].includes(status)) return no(409, "invalid_state", MSG[d]);
  if ((d === "return" || d === "sign_off") && makerId === actorId)
    return no(
      403,
      "segregation_of_duties",
      "You can't review or sign off a run you prepared.",
    );
  return null;
}

export const canRerun = (status: string) => COMPUTED.has(status);
export const canDelete = (locked: boolean): Refusal | null =>
  locked
    ? no(
        409,
        "run_locked",
        "This run is signed off and locked. Start a rerun to change anything.",
      )
    : null;

/** Collateral defaults the engine applies to names it auto-provisions (service._COLLATERAL_DEFAULTS). */
export const COLLATERAL_DEFAULTS: Record<
  string,
  { haircut: number; timeToRealize: number }
> = {
  "real estate": { haircut: 15, timeToRealize: 18 },
  "residential property": { haircut: 15, timeToRealize: 18 },
  "commercial property": { haircut: 20, timeToRealize: 24 },
  land: { haircut: 20, timeToRealize: 24 },
  "motor vehicle": { haircut: 25, timeToRealize: 6 },
  vehicle: { haircut: 25, timeToRealize: 6 },
  "cash deposit": { haircut: 0, timeToRealize: 0 },
  cash: { haircut: 0, timeToRealize: 0 },
  deposit: { haircut: 0, timeToRealize: 1 },
  "corporate guarantee": { haircut: 20, timeToRealize: 12 },
  "personal guarantee": { haircut: 30, timeToRealize: 12 },
  guarantee: { haircut: 25, timeToRealize: 12 },
  equipment: { haircut: 30, timeToRealize: 12 },
  machinery: { haircut: 35, timeToRealize: 12 },
  "government bond": { haircut: 5, timeToRealize: 1 },
  bond: { haircut: 10, timeToRealize: 3 },
  stock: { haircut: 30, timeToRealize: 5 },
  shares: { haircut: 30, timeToRealize: 5 },
  insurance: { haircut: 20, timeToRealize: 6 },
  inventory: { haircut: 50, timeToRealize: 6 },
  receivables: { haircut: 40, timeToRealize: 3 },
};

/** Threshold rows (lib/ecl-setup THRESHOLD_ROWS) with the engine defaults (validators.pd_criteria.PdThresholds). */
export const THRESHOLDS = [
  {
    id: "PD-04",
    key: "maxMonthGap",
    label: "Maximum month gap",
    description: "Largest allowed gap between consecutive reporting months.",
    unit: "months",
    group: "PD data",
    def: "1",
  },
  {
    id: "PD-05",
    key: "minTransitions",
    label: "Minimum transitions per segment",
    description: "Fewer transitions make the matrix unstable.",
    unit: "count",
    group: "PD data",
    def: "3",
  },
  {
    id: "PD-07",
    key: "stage3ShareMin",
    label: "Minimum Stage 3 share",
    description: "Lower bound for the share of exposure in Stage 3.",
    unit: "percent",
    group: "Portfolio plausibility",
    def: "0",
  },
  {
    id: "PD-08",
    key: "stage3ShareMax",
    label: "Maximum Stage 3 share",
    description: "Upper bound for the share of exposure in Stage 3.",
    unit: "percent",
    group: "Portfolio plausibility",
    def: "0.4",
  },
  {
    id: "PD-09",
    key: "cureRateMin",
    label: "Minimum cure rate",
    description: "Cure rates below this are flagged for review.",
    unit: "percent",
    group: "Portfolio plausibility",
    def: "0.02",
  },
  {
    id: "PD-10",
    key: "cureRateMax",
    label: "Maximum cure rate",
    description: "Cure rates above this are flagged for review.",
    unit: "percent",
    group: "Portfolio plausibility",
    def: "0.9",
  },
  {
    id: "PD-06",
    key: "offbooksAbsBand",
    label: "Offbooks tolerance band",
    description:
      "Allowed absolute swing in the share of loans leaving the book between months.",
    unit: "percent",
    group: "PD data",
    def: "0.1",
  },
] as const;
export type ThresholdKey = (typeof THRESHOLDS)[number]["key"];

/** Report kinds (runs/reports.py KINDS) as the web lists them. */
/** size: rough download size for the UI ("~40 KB"); formats: what POST /runs/:id/reports accepts. */
export const REPORT_KINDS = [
  { id: "stage", name: "Stage movement", twoRuns: false, description: "Loans, exposure, ECL and coverage by stage.", formats: ["xlsx", "csv"], size: "~20 KB" },
  { id: "rollforward", name: "ECL roll forward", twoRuns: true, description: "Opening to closing ECL against a prior run: new, derecognised, transfers, remeasurement.", formats: ["xlsx", "csv"], size: "~30 KB" },
  { id: "coverage", name: "Coverage by segment", twoRuns: false, description: "Exposure, ECL and coverage ratio per segment and stage.", formats: ["xlsx", "csv"], size: "~20 KB" },
  { id: "exceptions", name: "Exceptions register", twoRuns: false, description: "Every exception raised by validation and compute, with the action taken.", formats: ["xlsx", "csv"], size: "~50 KB to 5 MB" },
  { id: "recon", name: "Reconciliation pack", twoRuns: false, description: "The engine's reconciliation checks with expected and actual values.", formats: ["xlsx", "csv"], size: "~15 KB" },
  { id: "board", name: "Board pack", twoRuns: true, description: "Summary, movement and coverage for the board, against a prior run.", formats: ["xlsx", "csv"], size: "~60 KB" },
] as const;
/** Output workbooks (results.ARTIFACT_FILENAMES). */
export const ARTIFACT_FILENAMES: Record<string, string> = {
  PD_CALCS: "PD Calcs.xlsx",
  LOAN_DETAIL: "ECL Loan Detail.xlsx",
  PORTFOLIO_SUMMARY: "ECL Portfolio Summary.xlsx",
  LGD: "LGD.xlsx",
  RUNDOWN: "Contractual Rundown.xlsx",
  ECL_SUMMARY: "ECL Summary.xlsx",
  BUNDLE: "Run bundle.zip",
};

/** One reconciliation check in a single shape: engine rows ({name, expected, actual, difference, detail: string}) and seeded/legacy rows ({title, formula, detail: [k, v][]}). */
export type ReconCheck = { name: string; passed: boolean; expected: number | null; actual: number | null; difference: number | null; detail: string | null; formula: string | null; rows: [string, string][] };
export function reconChecks(raw: unknown): ReconCheck[] {
  if (!Array.isArray(raw)) return [];
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  return raw.map((c: Record<string, unknown>) => ({
    name: String(c.name ?? c.title ?? ""),
    passed: c.passed === true,
    expected: num(c.expected),
    actual: num(c.actual),
    difference: num(c.difference),
    detail: typeof c.detail === "string" ? c.detail : null,
    formula: typeof c.formula === "string" ? c.formula : null,
    rows: Array.isArray(c.detail) ? (c.detail as unknown[][]).map((r) => [String(r[0]), String(r[1])] as [string, string]) : [],
  }));
}

/** PD history row flag (P25): EC-17 the loan left the book, EC-16 it stayed in Stage 2/3 (no cure). */
export function pdFlag(from: number | string, to: number | string): "EC-16" | "EC-17" | null {
  if (to === "offbooks") return "EC-17";
  return from !== 1 && to !== 1 ? "EC-16" : null;
}
