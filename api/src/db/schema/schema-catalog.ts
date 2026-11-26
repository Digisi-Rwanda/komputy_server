import { bigint, boolean, index, jsonb, pgTable, primaryKey, text, unique, varchar } from "drizzle-orm/pg-core";
import { createdAt, tz, updatedAt } from "./enums";
import { users } from "./schema-auth";
import { tenants } from "./schema-tenancy";

/** One row per service/package; draft vs published JSON (services, packages, trial defaults). */
export const catalog = pgTable("catalog", {
  id: varchar("id", { length: 16 }).primaryKey(),
  draft: jsonb("draft").notNull(),
  published: jsonb("published").notNull(),
  publishedAt: tz("published_at"),
  publishedBy: varchar("published_by", { length: 26 }).references(() => users.id, { onDelete: "set null" }),
  updatedAt: updatedAt(),
});

export const entitlements = pgTable(
  "entitlements",
  {
    id: varchar("id", { length: 26 }).primaryKey(),
    tenantId: varchar("tenant_id", { length: 26 }).notNull().references(() => tenants.id, { onDelete: "cascade" }),
    service: varchar("service", { length: 16 }).notNull(),
    state: varchar("state", { length: 16 }).notNull(),
    trialEndsAt: tz("trial_ends_at"),
    startsAt: tz("starts_at"),
    endsAt: tz("ends_at"),
    limits: jsonb("limits").default({}).notNull(),
    watermark: boolean("watermark").default(false).notNull(),
    contractRef: text("contract_ref"),
    priceNote: text("price_note"),
    clientMessage: text("client_message"),
    updatedBy: varchar("updated_by", { length: 26 }).references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("ix_entitlements_tenant_id").on(t.tenantId),
    unique("entitlements_tenant_id_service_key").on(t.tenantId, t.service),
  ],
);

/** Metered usage per tenant/service/metric/period (e.g. period '2026-11'). */
export const usageCounters = pgTable(
  "usage_counters",
  {
    tenantId: varchar("tenant_id", { length: 26 }).notNull().references(() => tenants.id, { onDelete: "cascade" }),
    service: varchar("service", { length: 16 }).notNull(),
    metric: varchar("metric", { length: 32 }).notNull(),
    period: varchar("period", { length: 7 }).notNull(),
    count: bigint("count", { mode: "number" }).default(0).notNull(),
    updatedAt: updatedAt(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.service, t.metric, t.period] }),
    index("ix_usage_counters_tenant_id").on(t.tenantId),
  ],
);

export const accessRequests = pgTable(
  "access_requests",
  {
    id: varchar("id", { length: 26 }).primaryKey(),
    code: varchar("code", { length: 16 }).notNull().unique("access_requests_code_key"),
    // Nullable: platform-scope requests (e.g. signup) have no tenant yet.
    tenantId: varchar("tenant_id", { length: 26 }).references(() => tenants.id, { onDelete: "cascade" }),
    requesterId: varchar("requester_id", { length: 26 }).references(() => users.id, { onDelete: "set null" }),
    kind: varchar("kind", { length: 16 }).notNull(),
    service: varchar("service", { length: 16 }),
    scope: varchar("scope", { length: 8 }).notNull(),
    status: varchar("status", { length: 16 }).default("open").notNull(),
    details: jsonb("details").default({}).notNull(),
    assigneeId: varchar("assignee_id", { length: 26 }).references(() => users.id, { onDelete: "set null" }),
    source: text("source"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("ix_access_requests_scope_status").on(t.scope, t.status),
    index("ix_access_requests_tenant_id").on(t.tenantId),
  ],
);

export const requestEvents = pgTable(
  "request_events",
  {
    id: varchar("id", { length: 26 }).primaryKey(),
    requestId: varchar("request_id", { length: 26 })
      .notNull()
      .references(() => accessRequests.id, { onDelete: "cascade" }),
    actorId: varchar("actor_id", { length: 26 }).references(() => users.id, { onDelete: "set null" }),
    kind: varchar("kind", { length: 16 }).notNull(),
    note: text("note"),
    createdAt: createdAt(),
  },
  (t) => [index("ix_request_events_request_id").on(t.requestId)],
);
