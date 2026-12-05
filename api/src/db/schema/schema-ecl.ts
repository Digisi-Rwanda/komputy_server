import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  text,
  unique,
  uniqueIndex,
  varchar,
} from "drizzle-orm/pg-core";
import { createdAt, eclRunStatus, tz, updatedAt } from "./enums";

const id = () => varchar("id", { length: 26 }).primaryKey();
const tenantId = () => varchar("tenant_id", { length: 26 }).notNull();
const runId = () => varchar("run_id", { length: 26 }).notNull();

export const eclSegments = pgTable(
  "ecl_segments",
  {
    id: id(),
    tenantId: tenantId(),
    name: text("name").notNull(),
    source: text("source").default("manual").notNull(), // manual | data
    firstSeenRunId: varchar("first_seen_run_id", { length: 26 }),
    code: text("code"),
    createdByUserId: varchar("created_by_user_id", { length: 26 }).notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    deletedAt: tz("deleted_at"),
    isActive: boolean("is_active").default(true).notNull(),
  },
  (t) => [
    index("ecl_segments_tenant_idx").on(t.tenantId),
    uniqueIndex("ecl_segments_tenant_name_unique_idx").on(t.tenantId, t.name).where(sql`deleted_at IS NULL`),
  ],
);

export const eclCollateralTypes = pgTable(
  "ecl_collateral_types",
  {
    id: id(),
    tenantId: tenantId(),
    name: text("name").notNull(),
    isActive: boolean("is_active").default(true).notNull(),
    haircut: numeric("haircut", { precision: 5, scale: 2 }).notNull(),
    timeToRealize: integer("time_to_realize").notNull(),
    createdByUserId: varchar("created_by_user_id", { length: 26 }).notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    deletedAt: tz("deleted_at"),
  },
  (t) => [
    index("ecl_collateral_types_tenant_idx").on(t.tenantId),
    uniqueIndex("ecl_collateral_types_tenant_name_unique_idx").on(t.tenantId, t.name).where(sql`deleted_at IS NULL`),
  ],
);

/** pd_validation_thresholds: one live row per tenant. */
export const eclThresholds = pgTable(
  "ecl_thresholds",
  {
    id: id(),
    tenantId: tenantId(),
    maxMonthGap: integer("max_month_gap").default(1).notNull(),
    minTransitions: integer("min_transitions").default(3).notNull(),
    stage3ShareMin: numeric("stage3_share_min", { precision: 6, scale: 4 }).default("0").notNull(),
    stage3ShareMax: numeric("stage3_share_max", { precision: 6, scale: 4 }).default("0.4").notNull(),
    cureRateMin: numeric("cure_rate_min", { precision: 6, scale: 4 }).default("0.02").notNull(),
    cureRateMax: numeric("cure_rate_max", { precision: 6, scale: 4 }).default("0.9").notNull(),
    offbooksAbsBand: numeric("offbooks_abs_band", { precision: 6, scale: 4 }).default("0.1").notNull(),
    /** Each PUT soft-deletes the live row and inserts version + 1 (history = deleted rows). */
    version: integer("version").default(1).notNull(),
    changedByUserId: varchar("changed_by_user_id", { length: 26 }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    deletedAt: tz("deleted_at"),
  },
  (t) => [
    index("ix_ecl_thresholds_tenant_id").on(t.tenantId),
    uniqueIndex("ecl_thresholds_tenant_uniq").on(t.tenantId).where(sql`deleted_at IS NULL`),
  ],
);

/** New: workspace input templates (PD/LGD/EAD workbook layouts). */
export const eclTemplates = pgTable(
  "ecl_templates",
  {
    id: id(),
    tenantId: tenantId(),
    kind: text("kind").notNull(), // PD | LGD | EAD
    name: text("name").notNull(),
    version: integer("version").default(1).notNull(),
    fileId: varchar("file_id", { length: 26 }), // -> files.id
    mapping: jsonb("mapping").default({}).notNull(),
    isDefault: boolean("is_default").default(false).notNull(),
    createdByUserId: varchar("created_by_user_id", { length: 26 }).notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    deletedAt: tz("deleted_at"),
  },
  (t) => [index("ix_ecl_templates_tenant_id").on(t.tenantId)],
);

export const eclRuns = pgTable(
  "ecl_runs",
  {
    id: id(),
    tenantId: tenantId(),
    createdByUserId: varchar("created_by_user_id", { length: 26 }).notNull(),
    name: text("name").notNull(),
    /** Display id `RUN-0142`, unique per tenant (max+1 under the run tx). */
    ref: varchar("ref", { length: 16 }),
    description: text("description"),
    /** Reviewer picked at submit. */
    assignedReviewerId: varchar("assigned_reviewer_id", { length: 26 }),
    /** Thresholds + collateral snapshot taken at compute (Methodology shows historic values). */
    settings: jsonb("settings"),
    reportingPeriod: text("reporting_period"),
    currency: varchar("currency", { length: 8 }).default("USD").notNull(),
    reportingDate: date("reporting_date"),
    reconciliation: jsonb("reconciliation"),
    status: eclRunStatus("status").default("draft").notNull(),
    engineVersion: text("engine_version").default("v1.0.0").notNull(),
    engineProgress: jsonb("engine_progress"),
    inputHashes: jsonb("input_hashes"),
    combinePdFiles: boolean("combine_pd_files").default(true).notNull(),
    failureStage: text("failure_stage"),
    failureMessage: text("failure_message"),
    failureRef: text("failure_ref"),
    totalEcl: numeric("total_ecl", { precision: 20, scale: 6 }),
    totalOutstanding: numeric("total_outstanding", { precision: 20, scale: 6 }),
    coverageRatio: numeric("coverage_ratio", { precision: 10, scale: 6 }),
    runWarnings: jsonb("run_warnings"),
    startedAt: tz("started_at"),
    finishedAt: tz("finished_at"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    deletedAt: tz("deleted_at"),
    deletedByUserId: varchar("deleted_by_user_id", { length: 26 }),
    reviewStatus: varchar("review_status", { length: 16 }),
    reviewedByUserId: varchar("reviewed_by_user_id", { length: 26 }),
    signedOffAt: tz("signed_off_at"),
    lockedAt: tz("locked_at"),
    supersedesRunId: varchar("supersedes_run_id", { length: 26 }),
  },
  (t) => [
    index("ecl_runs_tenant_idx").on(t.tenantId),
    index("ecl_runs_tenant_created_idx").on(t.tenantId, t.createdAt),
    index("ecl_runs_tenant_status_idx").on(t.tenantId, t.status),
    uniqueIndex("ecl_runs_tenant_ref_unique_idx").on(t.tenantId, t.ref),
  ],
);

export const eclRunUploads = pgTable(
  "ecl_run_uploads",
  {
    id: id(),
    runId: runId(),
    tenantId: tenantId(),
    kind: text("kind").notNull(),
    originalFilename: text("original_filename").notNull(),
    sha256: varchar("sha256", { length: 64 }).notNull(),
    storagePath: text("storage_path").notNull(),
    fileSizeBytes: bigint("file_size_bytes", { mode: "number" }).notNull(),
    sheetCount: integer("sheet_count"),
    rowCount: integer("row_count"),
    validationStatus: text("validation_status"),
    warningsAccepted: boolean("warnings_accepted").default(false).notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("ecl_run_uploads_run_idx").on(t.runId), index("ecl_run_uploads_tenant_idx").on(t.tenantId)],
);

export const eclValidationJobs = pgTable(
  "ecl_validation_jobs",
  {
    id: id(),
    tenantId: tenantId(),
    runId: runId(),
    scope: varchar("scope", { length: 8 }).notNull(),
    status: varchar("status", { length: 16 }).notNull(),
    result: jsonb("result"),
    error: jsonb("error"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("ix_ecl_validation_jobs_run_id").on(t.runId),
    index("ix_ecl_validation_jobs_tenant_id").on(t.tenantId),
    uniqueIndex("uq_ecl_validation_jobs_active").on(t.runId, t.scope).where(sql`status IN ('queued','running')`),
  ],
);

export const eclRunReviewEvents = pgTable(
  "ecl_run_review_events",
  {
    id: id(),
    runId: varchar("run_id", { length: 26 })
      .notNull()
      .references(() => eclRuns.id, { onDelete: "cascade" }),
    tenantId: tenantId(),
    userId: varchar("user_id", { length: 26 }).notNull(),
    action: varchar("action", { length: 16 }).notNull(), // submitted | returned | signed_off | archived | comment
    comment: text("comment"),
    createdAt: createdAt(),
  },
  (t) => [index("ix_ecl_run_review_events_run_id").on(t.runId), index("ix_ecl_run_review_events_tenant_id").on(t.tenantId)],
);

export const eclRunExceptions = pgTable(
  "ecl_run_exceptions",
  {
    id: id(),
    runId: runId(),
    tenantId: tenantId(),
    seq: integer("seq").notNull(),
    category: text("category").notNull(),
    dataset: text("dataset").notNull(),
    loanId: text("loan_id").default("").notNull(),
    customerId: text("customer_id").default("").notNull(),
    field: text("field").notNull(),
    value: text("value").default("").notNull(),
    issue: text("issue").notNull(),
    action: text("action").notNull(),
  },
  (t) => [index("ix_ecl_run_exceptions_run_id").on(t.runId), index("ix_ecl_run_exceptions_tenant_id").on(t.tenantId)],
);

export const eclPdResults = pgTable(
  "ecl_pd_results",
  {
    id: id(),
    runId: runId(),
    tenantId: tenantId(),
    segment: text("segment").notNull(),
    month: integer("month").notNull(),
    transition: text("transition").notNull(),
    s1Prob: numeric("s1_prob", { precision: 10, scale: 8 }).notNull(),
    s2Prob: numeric("s2_prob", { precision: 10, scale: 8 }).notNull(),
    s3Prob: numeric("s3_prob", { precision: 10, scale: 8 }).notNull(),
    marginalPd: numeric("marginal_pd", { precision: 10, scale: 8 }).notNull(),
    cureRate: numeric("cure_rate", { precision: 10, scale: 8 }).notNull(),
  },
  (t) => [
    index("ecl_pd_results_run_idx").on(t.runId),
    index("ecl_pd_results_tenant_idx").on(t.tenantId),
    index("ecl_pd_results_run_segment_idx").on(t.runId, t.segment),
    unique("ecl_pd_results_unique").on(t.runId, t.segment, t.month, t.transition),
  ],
);

export const eclPdObservationSnapshots = pgTable(
  "ecl_pd_observation_snapshots",
  {
    id: id(),
    runId: runId(),
    tenantId: tenantId(),
    engineVersion: text("engine_version").notNull(),
    payload: jsonb("payload").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("ix_ecl_pd_observation_snapshots_run_id").on(t.runId),
    index("ix_ecl_pd_observation_snapshots_tenant_id").on(t.tenantId),
  ],
);

export const eclLgdResults = pgTable(
  "ecl_lgd_results",
  {
    id: id(),
    runId: runId(),
    tenantId: tenantId(),
    loanId: text("loan_id").notNull(),
    customerId: text("customer_id").notNull(),
    eir: numeric("eir", { precision: 10, scale: 8 }).notNull(),
    sumDiscountedCollat: numeric("sum_discounted_collat", { precision: 20, scale: 6 }).notNull(),
    /** Step 1 walkthrough per loan (exposure, proportion, per collateral type: value, allocated, haircut, years, factor, discounted); null before 0008. */
    detail: jsonb("detail"),
  },
  (t) => [
    index("ecl_lgd_results_run_idx").on(t.runId),
    index("ecl_lgd_results_run_tenant_idx").on(t.runId, t.tenantId),
    index("ecl_lgd_results_tenant_idx").on(t.tenantId),
    unique("ecl_lgd_results_unique").on(t.runId, t.loanId),
  ],
);

export const eclEadResults = pgTable(
  "ecl_ead_results",
  {
    id: id(),
    runId: runId(),
    tenantId: tenantId(),
    loanId: text("loan_id").notNull(),
    customerId: text("customer_id").notNull(),
    segment: text("segment").notNull(),
    stage: text("stage").notNull(),
    snapshotDate: date("snapshot_date").notNull(),
    periodSinceOrig: integer("period_since_orig").notNull(),
    periodToDiscount: integer("period_to_discount").notNull(),
    monthlyInstalment: numeric("monthly_instalment", { precision: 20, scale: 6 }).notNull(),
    balAfterRepayment: numeric("bal_after_repayment", { precision: 20, scale: 6 }).notNull(),
    balAfterMissed: numeric("bal_after_missed", { precision: 20, scale: 6 }).notNull(),
    marginalPd: numeric("marginal_pd", { precision: 10, scale: 8 }),
    lgw: numeric("lgw", { precision: 10, scale: 8 }).notNull(),
    lgd: numeric("lgd", { precision: 10, scale: 8 }).notNull(),
    creditLoss: numeric("credit_loss", { precision: 20, scale: 6 }).notNull(),
    discountedEcl: numeric("discounted_ecl", { precision: 20, scale: 6 }).notNull(),
    cureRate: numeric("cure_rate", { precision: 10, scale: 8 }),
    treatment: text("treatment"),
    pdRule: text("pd_rule"),
  },
  (t) => [
    index("ecl_ead_results_run_idx").on(t.runId),
    index("ecl_ead_results_tenant_idx").on(t.tenantId),
    index("ecl_ead_results_run_loan_idx").on(t.runId, t.loanId),
    index("ecl_ead_results_run_segment_idx").on(t.runId, t.segment),
  ],
);

export const eclLoanSummaries = pgTable(
  "ecl_loan_summaries",
  {
    id: id(),
    runId: runId(),
    tenantId: tenantId(),
    loanId: text("loan_id").notNull(),
    customerId: text("customer_id").notNull(),
    segment: text("segment").notNull(),
    stage: text("stage").notNull(),
    reportingDate: date("reporting_date").notNull(),
    outstanding: numeric("outstanding", { precision: 20, scale: 6 }).notNull(),
    discountedCollateral: numeric("discounted_collateral", { precision: 20, scale: 6 }).notNull(),
    eclBeforeCap: numeric("ecl_before_cap", { precision: 20, scale: 6 }).notNull(),
    eclCapped: boolean("ecl_capped").notNull(),
    totalEcl: numeric("total_ecl", { precision: 20, scale: 6 }).notNull(),
  },
  (t) => [
    index("ecl_loan_summaries_run_segment_idx").on(t.runId, t.segment),
    index("ix_ecl_loan_summaries_run_id").on(t.runId),
    index("ix_ecl_loan_summaries_tenant_id").on(t.tenantId),
  ],
);

export const eclOutputArtifacts = pgTable(
  "ecl_output_artifacts",
  {
    id: id(),
    runId: runId(),
    tenantId: tenantId(),
    kind: text("kind").notNull(),
    storagePath: text("storage_path").notNull(),
    sha256: varchar("sha256", { length: 64 }).notNull(),
    fileSizeBytes: bigint("file_size_bytes", { mode: "number" }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("ecl_output_artifacts_run_idx").on(t.runId), index("ecl_output_artifacts_tenant_idx").on(t.tenantId)],
);

/** One row per report/bundle request (id = outbox id, BullMQ job `ob_<id>`); status settles from the job when the list is read. */
export const eclExports = pgTable(
  "ecl_exports",
  {
    id: id(),
    tenantId: tenantId(),
    runId: varchar("run_id", { length: 26 }).notNull(),
    kind: text("kind").notNull(),
    format: varchar("format", { length: 8 }),
    status: varchar("status", { length: 16 }).default("pending").notNull(), // pending | ready | failed
    fileId: varchar("file_id", { length: 26 }),
    error: text("error"),
    requestedBy: varchar("requested_by", { length: 26 }).notNull(),
    createdAt: createdAt(),
    finishedAt: tz("finished_at"),
  },
  (t) => [index("ecl_exports_tenant_created_idx").on(t.tenantId, t.createdAt)],
);
