import { sql } from "drizzle-orm";
import { boolean, index, integer, jsonb, pgTable, text, varchar } from "drizzle-orm/pg-core";
import { createdAt, tz, updatedAt } from "./enums";
import { users } from "./schema-auth";

export const userNotifications = pgTable(
  "user_notifications",
  {
    id: varchar("id", { length: 26 }).primaryKey(),
    userId: varchar("user_id", { length: 26 }).notNull().references(() => users.id, { onDelete: "cascade" }),
    tenantId: varchar("tenant_id", { length: 26 }).notNull(),
    kind: varchar("kind", { length: 32 }).notNull(),
    title: varchar("title", { length: 255 }).notNull(),
    body: text("body").notNull(),
    isRead: boolean("is_read").default(false).notNull(),
    createdAt: createdAt(),
    readAt: tz("read_at"),
    href: text("href"),
    action: varchar("action", { length: 32 }),
  },
  (t) => [
    index("ix_user_notifications_tenant_id").on(t.tenantId),
    index("ix_user_notifications_user_created").on(t.userId, t.createdAt),
    index("ix_user_notifications_user_id").on(t.userId),
  ],
);

export const notificationPreferences = pgTable("notification_preferences", {
  id: varchar("id", { length: 26 }).primaryKey(),
  userId: varchar("user_id", { length: 26 })
    .notNull()
    .unique("notification_preferences_user_id_key")
    .references(() => users.id, { onDelete: "cascade" }),
  runCompleted: boolean("run_completed").default(true).notNull(),
  runFailed: boolean("run_failed").default(true).notNull(),
  weeklySummary: boolean("weekly_summary").default(false).notNull(),
  memberJoined: boolean("member_joined").default(true).notNull(),
  productUpdates: boolean("product_updates").default(false).notNull(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
  matrix: jsonb("matrix").default({}).notNull(),
  mutedKinds: text("muted_kinds").array().default(sql`'{}'::text[]`).notNull(),
  digest: varchar("digest", { length: 8 }).default("daily").notNull(),
});

export const emailOutbox = pgTable(
  "email_outbox",
  {
    id: varchar("id", { length: 26 }).primaryKey(),
    taskName: varchar("task_name", { length: 100 }).notNull(),
    payload: jsonb("payload").notNull(),
    status: varchar("status", { length: 20 }).notNull(),
    createdAt: createdAt(),
    dispatchedAt: tz("dispatched_at"),
    dispatchAttempts: integer("dispatch_attempts").default(0).notNull(),
    lastDispatchError: text("last_dispatch_error"),
  },
  (t) => [
    index("ix_email_outbox_status").on(t.status),
    index("ix_email_outbox_status_created").on(t.status, t.createdAt),
  ],
);
