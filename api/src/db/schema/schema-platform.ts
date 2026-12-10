import { sql } from "drizzle-orm";
import { boolean, check, date, index, integer, jsonb, pgTable, text, unique, varchar } from "drizzle-orm/pg-core";
import { createdAt, tz, updatedAt } from "./enums";
import { users } from "./schema-auth";
import { tenants } from "./schema-tenancy";

/** Komputy staff: the only source of platform roles (owner/admin, sales, support). */
export const staff = pgTable("staff", {
  userId: varchar("user_id", { length: 26 })
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  role: varchar("role", { length: 16 }).notNull(),
  createdAt: createdAt(),
});

export const supportSessions = pgTable(
  "support_sessions",
  {
    id: varchar("id", { length: 26 }).primaryKey(),
    tenantId: varchar("tenant_id", { length: 26 }).notNull().references(() => tenants.id, { onDelete: "cascade" }),
    staffId: varchar("staff_id", { length: 26 }).notNull().references(() => users.id, { onDelete: "cascade" }),
    reason: text("reason").notNull(),
    minutes: integer("minutes").notNull(),
    status: varchar("status", { length: 12 }).default("requested").notNull(),
    decidedBy: varchar("decided_by", { length: 26 }).references(() => users.id, { onDelete: "set null" }),
    decidedAt: tz("decided_at"),
    startsAt: tz("starts_at"),
    endsAt: tz("ends_at"),
    endedBy: varchar("ended_by", { length: 26 }).references(() => users.id, { onDelete: "set null" }),
    actionsLogged: integer("actions_logged").default(0).notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("ix_support_sessions_tenant_id").on(t.tenantId),
    check("ck_support_sessions_minutes", sql`${t.minutes} >= 15 AND ${t.minutes} <= 120`),
  ],
);

export const impersonationSessions = pgTable(
  "impersonation_sessions",
  {
    id: varchar("id", { length: 26 }).primaryKey(),
    platformUserId: varchar("platform_user_id", { length: 26 }).notNull(),
    targetTenantId: varchar("target_tenant_id", { length: 26 }).notNull(),
    startedAt: tz("started_at").defaultNow().notNull(),
    endedAt: tz("ended_at"),
    isActive: boolean("is_active").default(true).notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    index("impersonation_platform_active_idx").on(t.platformUserId, t.isActive),
    index("impersonation_target_tenant_idx").on(t.targetTenantId),
  ],
);

/** Merge of web engine_versions (id, is_current, release_date, changelog) and engine engine_versions (service, notes, status, promoted_*). */
export const engineVersions = pgTable(
  "engine_versions",
  {
    id: varchar("id", { length: 26 }).primaryKey(),
    version: text("version").notNull(),
    service: varchar("service", { length: 16 }).default("ecl").notNull(), // ecl | leases
    status: varchar("status", { length: 16 }).default("available").notNull(), // available | promoted | retired
    notes: text("notes"),
    isCurrent: boolean("is_current").default(false).notNull(),
    releaseDate: date("release_date"),
    changelog: jsonb("changelog").default([]).notNull(),
    createdByUserId: varchar("created_by_user_id", { length: 26 }),
    promotedAt: tz("promoted_at"),
    promotedBy: varchar("promoted_by", { length: 26 }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("engine_versions_is_current_idx").on(t.isCurrent),
    unique("engine_versions_version_service_key").on(t.version, t.service),
  ],
);

/**
 * The IFRS rulebook: provisions Komputy applies (IFRS 16, and later IFRS for SMEs Section 20 and IFRS 18), versioned per key.
 * Platform-wide, no tenant. The one in force on a date is the latest approved version with effective_from on or before it;
 * an approved "withdraw" version ends the provision. Summaries are Komputy's own words with paragraph references, never the
 * standard's text. Komputy staff propose versions by hand or from an uploaded amendment (AI) and approve them.
 */
export const ifrsRules = pgTable(
  "ifrs_rules",
  {
    id: varchar("id", { length: 26 }).primaryKey(),
    key: varchar("key", { length: 64 }).notNull(),
    version: integer("version").notNull(),
    framework: varchar("framework", { length: 32 }).notNull(),
    ref: text("ref").notNull(),
    title: text("title").notNull(),
    summary: text("summary").notNull(),
    params: jsonb("params").default({}).notNull(),
    applies: varchar("applies", { length: 16 }).notNull(), // calculation | check | disclosure | guidance
    change: varchar("change", { length: 16 }).default("new").notNull(), // new | amend | withdraw
    effectiveFrom: date("effective_from").notNull(),
    status: varchar("status", { length: 16 }).default("draft").notNull(), // draft | approved | rejected
    source: text("source").notNull(),
    uploadId: varchar("upload_id", { length: 26 }),
    quote: text("quote"),
    page: integer("page"),
    createdBy: varchar("created_by", { length: 26 }),
    createdAt: createdAt(),
    approvedBy: varchar("approved_by", { length: 26 }),
    approvedAt: tz("approved_at"),
  },
  (t) => [unique("ifrs_rules_key_version_key").on(t.key, t.version), index("ix_ifrs_rules_key").on(t.key)],
);

/** An amendment or new standard uploaded by Komputy staff; the worker reads it and proposes draft ifrs_rules versions. */
export const ifrsRuleUploads = pgTable("ifrs_rule_uploads", {
  id: varchar("id", { length: 26 }).primaryKey(),
  fileId: varchar("file_id", { length: 26 }).notNull(),
  fileName: text("file_name").notNull(),
  status: varchar("status", { length: 16 }).default("uploading").notNull(), // uploading | reading | done | failed
  message: text("message"),
  proposals: integer("proposals").default(0).notNull(),
  model: text("model"),
  cost: text("cost"),
  createdBy: varchar("created_by", { length: 26 }).notNull(),
  createdAt: createdAt(),
});
