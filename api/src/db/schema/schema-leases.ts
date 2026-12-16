import { sql } from "drizzle-orm";
import {
  boolean,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  serial,
  text,
  unique,
  uniqueIndex,
  varchar,
} from "drizzle-orm/pg-core";
import { createdAt, tz, updatedAt } from "./enums";

const id = () => varchar("id", { length: 26 }).primaryKey();
const tenantId = () => varchar("tenant_id", { length: 26 }).notNull();
const money = (name: string) => numeric(name, { precision: 20, scale: 2 });

export const leaseEntities = pgTable(
  "lease_entities",
  {
    id: id(),
    tenantId: tenantId().unique("lease_entities_tenant_id_key"),
    name: text("name").notNull(),
    currency: varchar("currency", { length: 8 }).notNull(),
    country: text("country").default("").notNull(),
    fyStartMonth: integer("fy_start_month").default(1).notNull(),
    bookName: text("book_name").notNull(),
    framework: varchar("framework", { length: 16 }).default("IFRS16").notNull(),
    standardVersion: text("standard_version").default("IFRS 16 (2016, as amended)").notNull(),
    /** IFRS 18: first day of the first financial year presented under it when applied early (C1); null = the first year beginning on or after 1 January 2027. */
    ifrs18From: date("ifrs18_from", { mode: "string" }),
    /** IAS 7 as amended by IFRS 18: financing (34A), or operating for an entity whose main business is investing or financing customers (34B-34D). */
    interestPaidActivity: varchar("interest_paid_activity", { length: 16 }).default("financing").notNull(),
    leaseSeq: integer("lease_seq").default(0).notNull(),
    batchSeq: integer("batch_seq").default(0).notNull(),
    importSeq: integer("import_seq").default(0).notNull(),
    importMapping: jsonb("import_mapping"),
    intakeAiEnabled: boolean("intake_ai_enabled").default(false).notNull(),
    intakeModel: varchar("intake_model", { length: 16 }).default("qwen").notNull(),
    intakeFallback: boolean("intake_fallback").default(false).notNull(),
    intakePresets: jsonb("intake_presets").default([]).notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
);

export const leaseSetupVersions = pgTable(
  "lease_setup_versions",
  {
    id: id(),
    tenantId: tenantId(),
    kind: varchar("kind", { length: 16 }).notNull(),
    version: integer("version").notNull(),
    effectiveFrom: date("effective_from").notNull(),
    status: varchar("status", { length: 16 }).notNull(),
    reason: text("reason").notNull(),
    data: jsonb("data").notNull(),
    createdBy: varchar("created_by", { length: 26 }).notNull(),
    createdAt: createdAt(),
    approvedBy: varchar("approved_by", { length: 26 }),
    approvedAt: tz("approved_at"),
  },
  (t) => [
    index("ix_lease_setup_versions_tenant_id").on(t.tenantId),
    uniqueIndex("lease_setup_one_pending").on(t.tenantId, t.kind).where(sql`status = 'in_review'`),
    unique("lease_setup_versions_tenant_id_kind_version_key").on(t.tenantId, t.kind, t.version),
  ],
);

export const leasePeriods = pgTable(
  "lease_periods",
  {
    id: id(),
    tenantId: tenantId(),
    key: varchar("key", { length: 7 }).notNull(),
    status: varchar("status", { length: 16 }).default("open").notNull(),
    lockedBy: varchar("locked_by", { length: 26 }),
    lockedAt: tz("locked_at"),
    reopenLog: jsonb("reopen_log").notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("ix_lease_periods_tenant_id").on(t.tenantId), unique("lease_periods_tenant_id_key_key").on(t.tenantId, t.key)],
);

export const leaseCounterparties = pgTable(
  "lease_counterparties",
  {
    id: id(),
    tenantId: tenantId(),
    name: text("name").notNull(),
    vendorRef: text("vendor_ref"),
    createdAt: createdAt(),
  },
  (t) => [
    index("ix_lease_counterparties_tenant_id").on(t.tenantId),
    uniqueIndex("lease_cp_tenant_name_uq").on(t.tenantId, sql`lower(${t.name})`),
  ],
);

export const leases = pgTable(
  "leases",
  {
    id: id(),
    tenantId: tenantId(),
    code: varchar("code", { length: 16 }).notNull(),
    name: text("name").notNull(),
    assetClass: varchar("asset_class", { length: 16 }).notNull(),
    counterpartyId: varchar("counterparty_id", { length: 26 }).default("").notNull(),
    entityId: varchar("entity_id", { length: 26 }).notNull(),
    location: text("location").default("").notNull(),
    currency: varchar("currency", { length: 8 }).notNull(),
    ownerId: varchar("owner_id", { length: 26 }).notNull(),
    costCentre: text("cost_centre").default("").notNull(),
    contractTotal: money("contract_total"),
    signatureDate: date("signature_date"),
    contractEndDate: date("contract_end_date"),
    wizardStep: integer("wizard_step").default(0).notNull(),
    rev: integer("rev").default(1).notNull(),
    importBatchId: varchar("import_batch_id", { length: 26 }),
    intakeSource: jsonb("intake_source"),
    verificationFailed: boolean("verification_failed").default(false).notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("ix_leases_tenant_id").on(t.tenantId),
    index("leases_tenant_updated_idx").on(t.tenantId, t.updatedAt),
    unique("leases_tenant_id_code_key").on(t.tenantId, t.code),
  ],
);

export const leaseVersions = pgTable(
  "lease_versions",
  {
    id: id(),
    tenantId: tenantId(),
    leaseId: varchar("lease_id", { length: 26 })
      .notNull()
      .references(() => leases.id, { onDelete: "cascade" }),
    n: integer("n").notNull(),
    status: varchar("status", { length: 16 }).notNull(),
    event: varchar("event", { length: 16 }).notNull(),
    effectiveDate: date("effective_date"),
    reason: text("reason").default("").notNull(),
    terms: jsonb("terms").notNull(),
    assessment: jsonb("assessment").notNull(),
    rate: jsonb("rate").notNull(),
    scopeDecrease: numeric("scope_decrease", { precision: 12, scale: 8 }),
    terminationPenalty: money("termination_penalty"),
    comments: jsonb("comments").notNull(),
    createdBy: varchar("created_by", { length: 26 }).notNull(),
    createdAt: createdAt(),
    submittedBy: varchar("submitted_by", { length: 26 }),
    submittedAt: tz("submitted_at"),
    approverId: varchar("approver_id", { length: 26 }),
    decidedBy: varchar("decided_by", { length: 26 }),
    decidedAt: tz("decided_at"),
    calcLiability: money("calc_liability"),
    calcRou: money("calc_rou"),
    calcChecksOk: boolean("calc_checks_ok"),
    calcAt: tz("calc_at"),
    inputChecksum: varchar("input_checksum", { length: 64 }),
    engineVersion: varchar("engine_version", { length: 32 }),
    attributes: jsonb("attributes").default({}).notNull(),
  },
  (t) => [
    index("ix_lease_versions_lease_id").on(t.leaseId),
    index("ix_lease_versions_tenant_id").on(t.tenantId),
    uniqueIndex("lease_versions_one_pending").on(t.leaseId).where(sql`status IN ('draft', 'in_review', 'returned')`),
    unique("lease_versions_lease_id_n_key").on(t.leaseId, t.n),
  ],
);

export const leaseBooks = pgTable(
  "lease_books",
  {
    leaseId: varchar("lease_id", { length: 26 })
      .primaryKey()
      .references(() => leases.id, { onDelete: "cascade" }),
    tenantId: tenantId(),
    chainChecksum: varchar("chain_checksum", { length: 64 }).notNull(),
    engineVersion: varchar("engine_version", { length: 32 }).notNull(),
    exempt: boolean("exempt").notNull(),
    rows: jsonb("rows").notNull(),
    journals: jsonb("journals").notNull(),
    segments: jsonb("segments").notNull(),
    computedAt: tz("computed_at").defaultNow().notNull(),
    /** capitalised (IFRS 16 or SMEs finance lease) | expensed (IFRS 16 exemption) | operating | operating_as_paid (SMEs 20.15(b)). */
    treatment: varchar("treatment", { length: 24 }).default("capitalised").notNull(),
    /** IFRS for SMEs: {class, decided, reasons[]} as the engine applied it; null under full IFRS. */
    classification: jsonb("classification"),
    /** md5 of the stored journals, kept by Postgres: a draft journal batch notices a rebuild that kept the same chain. */
    journalsChecksum: varchar("journals_checksum", { length: 32 }).generatedAlwaysAs(sql`md5(journals::text)`).notNull(),
  },
  (t) => [index("ix_lease_books_tenant_id").on(t.tenantId)],
);

/**
 * IFRS for SMEs Section 20: a reviewer's finance / operating decision for a lease and the facts behind it. Without a
 * decision the engine applies its own suggestion from the 20.5 situations (stored on lease_books.classification).
 */
export const leaseClassifications = pgTable(
  "lease_classifications",
  {
    leaseId: varchar("lease_id", { length: 26 }).primaryKey().references(() => leases.id, { onDelete: "cascade" }),
    tenantId: tenantId(),
    decision: varchar("decision", { length: 16 }), // finance | operating | null = follow the suggestion
    /** transfersOwnership, specialised (bool), economicLifeYears (number), fairValue (decimal string), inflationLinked (bool); changeFrom (version n), changeFairValue, changeRate: from that change the lease is of the other class than the decision (20.8) */
    facts: jsonb("facts").default({}).notNull(),
    rationale: text("rationale").default("").notNull(),
    decidedBy: varchar("decided_by", { length: 26 }),
    decidedAt: tz("decided_at"),
    updatedAt: updatedAt(),
  },
  (t) => [index("ix_lease_classifications_tenant_id").on(t.tenantId)],
);

export const leaseDocuments = pgTable(
  "lease_documents",
  {
    id: id(),
    tenantId: tenantId(),
    leaseId: varchar("lease_id", { length: 26 })
      .notNull()
      .references(() => leases.id, { onDelete: "cascade" }),
    versionN: integer("version_n").notNull(),
    name: text("name").notNull(),
    size: integer("size").notNull(),
    contentType: text("content_type").notNull(),
    sha256: varchar("sha256", { length: 64 }).notNull(),
    kind: varchar("kind", { length: 16 }).notNull(),
    storageKey: text("storage_key").notNull(),
    uploadedBy: varchar("uploaded_by", { length: 26 }).notNull(),
    uploadedAt: tz("uploaded_at").defaultNow().notNull(),
  },
  (t) => [
    index("ix_lease_documents_lease_id").on(t.leaseId),
    index("ix_lease_documents_tenant_id").on(t.tenantId),
    unique("lease_documents_tenant_id_sha256_key").on(t.tenantId, t.sha256),
  ],
);

export const leaseCloseRuns = pgTable(
  "lease_close_runs",
  {
    id: id(),
    tenantId: tenantId(),
    period: varchar("period", { length: 7 }).notNull(),
    steps: jsonb("steps").notNull(),
    batchId: varchar("batch_id", { length: 26 }),
    startedBy: varchar("started_by", { length: 26 }).notNull(),
    startedAt: tz("started_at").defaultNow().notNull(),
  },
  (t) => [
    index("ix_lease_close_runs_tenant_id").on(t.tenantId),
    unique("lease_close_runs_tenant_id_period_key").on(t.tenantId, t.period),
  ],
);

export const leaseActualPayments = pgTable(
  "lease_actual_payments",
  {
    id: id(),
    tenantId: tenantId(),
    closeId: varchar("close_id", { length: 26 })
      .notNull()
      .references(() => leaseCloseRuns.id, { onDelete: "cascade" }),
    date: date("date").notNull(),
    vendor: text("vendor").notNull(),
    amount: money("amount").notNull(),
    reference: text("reference").notNull(),
    leaseId: varchar("lease_id", { length: 26 }),
    expected: money("expected"),
    /** A lease in another currency: its currency, and the expected payment in the functional currency at the month's average rate. */
    currency: varchar("currency", { length: 3 }),
    expectedFunctional: money("expected_functional"),
    /** The currency the bank line was in (the file's currency column, else the one its amount matched). */
    paidIn: varchar("paid_in", { length: 3 }),
    match: varchar("match", { length: 16 }).notNull(),
    resolution: varchar("resolution", { length: 16 }),
    resolutionNote: text("resolution_note"),
    resolvedBy: varchar("resolved_by", { length: 26 }),
  },
  (t) => [
    index("ix_lease_actual_payments_close_id").on(t.closeId),
    index("ix_lease_actual_payments_tenant_id").on(t.tenantId),
  ],
);

export const leaseJournalBatches = pgTable(
  "lease_journal_batches",
  {
    id: id(),
    tenantId: tenantId(),
    code: varchar("code", { length: 32 }).notNull(),
    period: varchar("period", { length: 7 }).notNull(),
    type: varchar("type", { length: 16 }).notNull(),
    status: varchar("status", { length: 16 }).notNull(),
    sourceChecksum: varchar("source_checksum", { length: 64 }).default("").notNull(),
    /** Foreign currency leases at this period end, in the functional currency (IAS 21), for the reconciliation: {leaseId: {currency, liab, rou}}. */
    fxBalances: jsonb("fx_balances").default({}).notNull(),
    idempotencyKey: text("idempotency_key").notNull().unique("lease_journal_batches_idempotency_key_key"),
    createdBy: varchar("created_by", { length: 26 }).notNull(),
    createdAt: createdAt(),
    approvedBy: varchar("approved_by", { length: 26 }),
    approvedAt: tz("approved_at"),
    exportedAt: tz("exported_at"),
    erpRef: text("erp_ref"),
    postedBy: varchar("posted_by", { length: 26 }),
    postedAt: tz("posted_at"),
    reversalOf: varchar("reversal_of", { length: 26 }),
    reversedBy: varchar("reversed_by", { length: 26 }),
  },
  (t) => [
    index("ix_lease_journal_batches_tenant_id").on(t.tenantId),
    uniqueIndex("lease_batches_erp_ref_uq").on(t.tenantId, t.erpRef).where(sql`erp_ref IS NOT NULL`),
    unique("lease_journal_batches_tenant_id_code_key").on(t.tenantId, t.code),
  ],
);

export const leaseJournalLines = pgTable(
  "lease_journal_lines",
  {
    id: serial("id").primaryKey(),
    tenantId: tenantId(),
    batchId: varchar("batch_id", { length: 26 })
      .notNull()
      .references(() => leaseJournalBatches.id, { onDelete: "cascade" }),
    leaseId: varchar("lease_id", { length: 26 }).notNull(),
    account: varchar("account", { length: 32 }).notNull(),
    kind: varchar("kind", { length: 16 }).notNull(),
    debit: money("debit").notNull(),
    credit: money("credit").notNull(),
    catchUp: boolean("catch_up").default(false).notNull(),
  },
  (t) => [
    index("ix_lease_journal_lines_batch_id").on(t.batchId),
    index("ix_lease_journal_lines_lease_id").on(t.leaseId),
    index("ix_lease_journal_lines_tenant_id").on(t.tenantId),
  ],
);

export const leasePostedBalances = pgTable(
  "lease_posted_balances",
  {
    tenantId: tenantId(),
    leaseId: varchar("lease_id", { length: 26 }).notNull(),
    account: varchar("account", { length: 32 }).notNull(),
    amount: money("amount").notNull(),
  },
  (t) => [
    index("ix_lease_posted_balances_tenant_id").on(t.tenantId),
    primaryKey({ columns: [t.leaseId, t.account], name: "lease_posted_balances_pkey" }),
  ],
);

export const leaseImportBatches = pgTable(
  "lease_import_batches",
  {
    id: id(),
    tenantId: tenantId(),
    code: varchar("code", { length: 16 }).notNull(),
    fileName: text("file_name").notNull(),
    sha256: varchar("sha256", { length: 64 }).notNull(),
    size: integer("size").notNull(),
    status: varchar("status", { length: 16 }).notNull(),
    progress: integer("progress").default(0).notNull(),
    retryOnly: boolean("retry_only").default(false).notNull(),
    headers: jsonb("headers").notNull(),
    mapping: jsonb("mapping").notNull(),
    warningsAccepted: boolean("warnings_accepted").default(false).notNull(),
    warningsAcceptedBy: varchar("warnings_accepted_by", { length: 26 }),
    templateVersion: text("template_version").notNull(),
    kind: varchar("kind", { length: 16 }).default("legacy").notNull(),
    preset: text("preset"),
    sheets: jsonb("sheets").default([]).notNull(),
    files: jsonb("files").default([]).notNull(),
    createdBy: varchar("created_by", { length: 26 }).notNull(),
    createdAt: createdAt(),
    committedBy: varchar("committed_by", { length: 26 }),
    committedAt: tz("committed_at"),
  },
  (t) => [
    index("ix_lease_import_batches_tenant_id").on(t.tenantId),
    uniqueIndex("lease_imports_committed_sha_uq").on(t.tenantId, t.sha256).where(sql`status = 'committed'`),
    unique("lease_import_batches_tenant_id_code_key").on(t.tenantId, t.code),
  ],
);

export const leaseImportRows = pgTable(
  "lease_import_rows",
  {
    id: serial("id").primaryKey(),
    tenantId: tenantId(),
    batchId: varchar("batch_id", { length: 26 })
      .notNull()
      .references(() => leaseImportBatches.id, { onDelete: "cascade" }),
    row: integer("row").notNull(),
    ref: text("ref").default("").notNull(),
    name: text("name").default("").notNull(),
    values: jsonb("values").notNull(),
    issues: jsonb("issues").notNull(),
    action: varchar("action", { length: 16 }).default("create").notNull(),
    leaseId: varchar("lease_id", { length: 26 }),
    /** An amendment that changes a new lease in the same upload: that lease's item (row id). */
    waitsFor: integer("waits_for"),
    outcome: varchar("outcome", { length: 16 }),
    outcomeMessage: text("outcome_message"),
    status: varchar("status", { length: 16 }),
    documentId: varchar("document_id", { length: 26 }),
    fileName: text("file_name"),
    fields: jsonb("fields").default({}).notNull(),
    arrays: jsonb("arrays").default({}).notNull(),
    model: varchar("model", { length: 32 }),
    tokens: integer("tokens"),
    cost: numeric("cost", { precision: 12, scale: 6 }),
    message: text("message"),
  },
  (t) => [index("ix_lease_import_rows_batch_id").on(t.batchId), index("ix_lease_import_rows_tenant_id").on(t.tenantId)],
);

const versionId = () =>
  varchar("version_id", { length: 26 })
    .notNull()
    .references(() => leaseVersions.id, { onDelete: "cascade" });

/** Step rents, CPI and variable lines per version (intake); the engine reads them through terms.paymentRule. */
export const leasePaymentLines = pgTable(
  "lease_payment_lines",
  {
    id: id(),
    tenantId: tenantId(),
    versionId: versionId(),
    seq: integer("seq").notNull(),
    fromDate: date("from_date"),
    toDate: date("to_date"),
    amount: money("amount").notNull(),
    frequency: varchar("frequency", { length: 16 }).notNull(),
    kind: varchar("kind", { length: 24 }).notNull(),
    indexName: text("index_name"),
    indexBase: text("index_base"),
  },
  (t) => [index("ix_lease_payment_lines_version_id").on(t.versionId), index("ix_lease_payment_lines_tenant_id").on(t.tenantId)],
);

export const leaseOptions = pgTable(
  "lease_options",
  {
    id: id(),
    tenantId: tenantId(),
    versionId: versionId(),
    kind: varchar("kind", { length: 16 }).notNull(),
    exerciseFrom: date("exercise_from"),
    exerciseTo: date("exercise_to"),
    newEndDate: date("new_end_date"),
    price: money("price"),
    reasonablyCertain: boolean("reasonably_certain").notNull(),
  },
  (t) => [index("ix_lease_options_version_id").on(t.versionId), index("ix_lease_options_tenant_id").on(t.tenantId)],
);

export const leaseComponents = pgTable(
  "lease_components",
  {
    id: id(),
    tenantId: tenantId(),
    versionId: versionId(),
    name: text("name").notNull(),
    kind: varchar("kind", { length: 16 }).notNull(),
    amount: money("amount").notNull(),
    frequency: varchar("frequency", { length: 16 }).notNull(),
  },
  (t) => [index("ix_lease_components_version_id").on(t.versionId), index("ix_lease_components_tenant_id").on(t.tenantId)],
);

export const leaseSavedViews = pgTable(
  "lease_saved_views",
  {
    id: id(),
    tenantId: tenantId(),
    userId: varchar("user_id", { length: 26 }).notNull(),
    name: text("name").notNull(),
    query: text("query").notNull(),
    shared: boolean("shared").default(false).notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("ix_lease_saved_views_tenant_id").on(t.tenantId)],
);

export const leaseAlertsSent = pgTable(
  "lease_alerts_sent",
  {
    tenantId: tenantId(),
    leaseId: varchar("lease_id", { length: 26 }).notNull(),
    key: varchar("key", { length: 64 }).notNull(),
    sentAt: tz("sent_at").defaultNow().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.leaseId, t.key], name: "lease_alerts_sent_pkey" }),
    index("ix_lease_alerts_sent_tenant_id").on(t.tenantId),
  ],
);
