import { sql } from "drizzle-orm";
import { bigint, index, integer, jsonb, pgTable, primaryKey, text, varchar } from "drizzle-orm/pg-core";
import { createdAt, tz, updatedAt } from "./enums";

/** Transactional outbox: rows written in the business tx, relayed to the job queue. */
export const outbox = pgTable(
  "outbox",
  {
    id: varchar("id", { length: 26 }).primaryKey(),
    tenantId: varchar("tenant_id", { length: 26 }),
    type: text("type").notNull(),
    queue: text("queue").notNull(),
    payload: jsonb("payload").notNull(),
    runAt: tz("run_at").defaultNow().notNull(),
    sentAt: tz("sent_at"),
    createdAt: createdAt(),
  },
  (t) => [index("ix_outbox_pending").on(t.sentAt, t.runAt).where(sql`sent_at IS NULL`)],
);

export const idempotencyKeys = pgTable(
  "idempotency_keys",
  {
    key: varchar("key", { length: 128 }).notNull(),
    userId: varchar("user_id", { length: 64 }).notNull(),
    bodyHash: varchar("body_hash", { length: 64 }).notNull(),
    status: integer("status"),
    response: jsonb("response"),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.key, t.userId] })],
);

/** Append-only, hash-chained. Original user_id -> actor_id, event_type -> action. */
export const auditLogs = pgTable(
  "audit_logs",
  {
    id: varchar("id", { length: 26 }).primaryKey(),
    tenantId: varchar("tenant_id", { length: 26 }),
    actorId: varchar("actor_id", { length: 26 }),
    action: varchar("action", { length: 64 }).notNull(),
    resourceType: varchar("resource_type", { length: 64 }),
    resourceId: varchar("resource_id", { length: 64 }),
    status: varchar("status", { length: 20 }).default("success").notNull(),
    errorCode: varchar("error_code", { length: 50 }),
    details: jsonb("details"),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    ipAddressHash: varchar("ip_address_hash", { length: 64 }),
    userAgentHash: varchar("user_agent_hash", { length: 64 }),
    createdAt: createdAt(),
    chainSeq: bigint("chain_seq", { mode: "number" }).unique("audit_logs_chain_seq_key"),
    chainPrev: varchar("chain_prev", { length: 64 }),
    chainHash: varchar("chain_hash", { length: 64 }),
  },
  (t) => [
    index("audit_created_at_idx").on(t.createdAt),
    index("audit_action_idx").on(t.action),
    index("audit_tenant_id_idx").on(t.tenantId),
    index("audit_actor_action_time_idx").on(t.actorId, t.action, t.createdAt),
    index("audit_actor_idx").on(t.actorId),
    index("audit_resource_idx").on(t.resourceType, t.resourceId),
  ],
);

export const files = pgTable(
  "files",
  {
    id: varchar("id", { length: 26 }).primaryKey(),
    tenantId: varchar("tenant_id", { length: 26 }),
    purpose: text("purpose").notNull(),
    key: text("key").notNull().unique("files_key_key"),
    filename: text("filename"),
    contentType: text("content_type"),
    size: bigint("size", { mode: "number" }),
    sha256: varchar("sha256", { length: 64 }),
    status: text("status").default("pending").notNull(), // pending | uploaded | deleted
    uploadId: text("upload_id"),
    createdBy: varchar("created_by", { length: 26 }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("ix_files_tenant_id").on(t.tenantId)],
);
