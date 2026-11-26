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
