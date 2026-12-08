import { sql } from "drizzle-orm";
import { boolean, index, integer, jsonb, pgTable, text, unique, uniqueIndex, varchar } from "drizzle-orm/pg-core";
import { createdAt, tz, updatedAt } from "./enums";
import { users } from "./schema-auth";

export const tenants = pgTable(
  "tenants",
  {
    id: varchar("id", { length: 26 }).primaryKey(),
    name: text("name").notNull(),
    slug: text("slug").notNull(),
    plan: varchar("plan", { length: 32 }).default("trial").notNull(),
    status: varchar("status", { length: 32 }).default("trial").notNull(),
    currency: varchar("currency", { length: 8 }).default("USD").notNull(),
    reportingCadence: varchar("reporting_cadence", { length: 16 }).default("monthly").notNull(),
    timezone: varchar("timezone", { length: 64 }).default("Africa/Kigali").notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    deletedAt: tz("deleted_at"),
    region: text("region"),
    mrrCents: integer("mrr_cents").default(0).notNull(),
    engineVersionPin: text("engine_version_pin"),
    closeRequestedAt: tz("close_requested_at"),
    closeRequestedBy: varchar("close_requested_by", { length: 26 }),
    logo: text("logo"),
    metadata: text("metadata"),
    legalName: text("legal_name"),
    country: varchar("country", { length: 64 }),
    fiscalYearEnd: varchar("fiscal_year_end", { length: 5 }).default("12-31").notNull(),
    // Workspace security settings (source of truth).
    requireMfa: boolean("require_mfa").default(false).notNull(),
    intakeAiDisabled: boolean("intake_ai_disabled").default(false).notNull(),
    allowedDomains: text("allowed_domains").array().default(sql`'{}'::text[]`).notNull(),
    sessionTimeoutHours: integer("session_timeout_hours").default(8).notNull(),
    idleSignout: boolean("idle_signout").default(true).notNull(),
    supportPolicy: varchar("support_policy", { length: 8 }).default("ask").notNull(),
    accountManagerId: varchar("account_manager_id", { length: 26 }).references(() => users.id, { onDelete: "set null" }),
    authzVersion: integer("authz_version").default(1).notNull(),
  },
  (t) => [uniqueIndex("tenants_slug_active_idx").on(t.slug).where(sql`deleted_at IS NULL`)],
);

export const tenantMemberships = pgTable(
  "tenant_memberships",
  {
    id: varchar("id", { length: 26 }).primaryKey(),
    userId: varchar("user_id", { length: 26 }).notNull().references(() => users.id, { onDelete: "cascade" }),
    tenantId: varchar("tenant_id", { length: 26 }).notNull().references(() => tenants.id, { onDelete: "cascade" }),
    role: varchar("role", { length: 32 }).default("analyst").notNull(),
    status: varchar("status", { length: 32 }).default("active").notNull(),
    joinedAt: tz("joined_at").defaultNow().notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    workspaceRole: varchar("workspace_role", { length: 16 }).default("member").notNull(),
  },
  (t) => [
    index("memberships_tenant_idx").on(t.tenantId),
    index("memberships_user_idx").on(t.userId),
    unique("memberships_unique").on(t.userId, t.tenantId),
  ],
);

export const memberServiceRoles = pgTable(
  "member_service_roles",
  {
    id: varchar("id", { length: 26 }).primaryKey(),
    tenantId: varchar("tenant_id", { length: 26 }).notNull(),
    membershipId: varchar("membership_id", { length: 26 })
      .notNull()
      .references(() => tenantMemberships.id, { onDelete: "cascade" }),
    service: varchar("service", { length: 16 }).notNull(),
    role: varchar("role", { length: 16 }).notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("ix_member_service_roles_tenant_id").on(t.tenantId),
    unique("member_service_roles_membership_id_service_key").on(t.membershipId, t.service),
  ],
);

export const invitations = pgTable(
  "invitations",
  {
    id: varchar("id", { length: 26 }).primaryKey(),
    email: text("email").notNull(),
    tenantId: varchar("tenant_id", { length: 26 }).notNull().references(() => tenants.id, { onDelete: "cascade" }),
    invitedByUserId: varchar("invited_by_user_id", { length: 26 }).notNull(),
    role: varchar("role", { length: 32 }).default("analyst").notNull(),
    tokenHash: varchar("token_hash", { length: 64 }).unique("invitations_token_hash_key"),
    status: varchar("status", { length: 32 }).default("pending").notNull(),
    expiresAt: tz("expires_at").notNull(),
    acceptedAt: tz("accepted_at"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    workspaceRole: varchar("workspace_role", { length: 16 }).default("member").notNull(),
    serviceRoles: jsonb("service_roles").default({}).notNull(),
    message: text("message"),
  },
  (t) => [index("ix_invitations_tenant_id").on(t.tenantId)],
);

export const workspaceNotes = pgTable(
  "workspace_notes",
  {
    id: varchar("id", { length: 26 }).primaryKey(),
    tenantId: varchar("tenant_id", { length: 26 }).notNull().references(() => tenants.id, { onDelete: "cascade" }),
    authorId: varchar("author_id", { length: 26 }).references(() => users.id, { onDelete: "set null" }),
    body: text("body").notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("ix_workspace_notes_tenant_id").on(t.tenantId)],
);
