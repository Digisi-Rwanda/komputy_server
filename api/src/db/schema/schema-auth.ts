import { sql } from "drizzle-orm";
import { boolean, index, integer, jsonb, pgTable, text, uniqueIndex, varchar } from "drizzle-orm/pg-core";
import { createdAt, tz, updatedAt } from "./enums";
import { tenants } from "./schema-tenancy";

export const users = pgTable(
  "users",
  {
    id: varchar("id", { length: 26 }).primaryKey(),
    email: text("email").notNull(),
    name: text("name").notNull(),
    hashedPassword: text("hashed_password").default("").notNull(),
    isActive: boolean("is_active").default(true).notNull(),
    isEmailVerified: boolean("is_email_verified").default(false).notNull(),
    failedLoginCount: integer("failed_login_count").default(0).notNull(),
    lockedUntil: tz("locked_until"),
    lastLoginAt: tz("last_login_at"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    deletedAt: tz("deleted_at"),
    title: text("title"),
    avatarStoragePath: text("avatar_storage_path"),
    phone: varchar("phone", { length: 32 }),
    locale: varchar("locale", { length: 8 }).default("en").notNull(),
    timeZone: varchar("time_zone", { length: 64 }).default("Africa/Kigali").notNull(),
    numberFormat: varchar("number_format", { length: 16 }).default("1,234.56").notNull(),
    image: text("image"),
    avatarData: text("avatar_data"),
    /** Appearance prefs (density, motion, negatives) synced across browsers. */
    appearance: jsonb("appearance").default({}).notNull(),
  },
  (t) => [uniqueIndex("users_email_active_idx").on(t.email).where(sql`deleted_at IS NULL`)],
);

/** auth_accounts: provider links; `password` holds the credential hash for provider 'credential'. */
export const accounts = pgTable(
  "accounts",
  {
    id: varchar("id", { length: 26 }).primaryKey(),
    userId: varchar("user_id", { length: 26 }).notNull().references(() => users.id, { onDelete: "cascade" }),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: tz("access_token_expires_at"),
    refreshTokenExpiresAt: tz("refresh_token_expires_at"),
    scope: text("scope"),
    password: text("password"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("ix_accounts_user_id").on(t.userId)],
);

/** Merge of sessions (device info) + auth_sessions (expiry, ip, ua, active org, impersonation) + token_blacklist (revocation). */
export const sessions = pgTable(
  "sessions",
  {
    id: varchar("id", { length: 26 }).primaryKey(),
    userId: varchar("user_id", { length: 26 }).notNull().references(() => users.id, { onDelete: "cascade" }),
    token: text("token").unique("sessions_token_key"),
    expiresAt: tz("expires_at").notNull(),
    ipAddress: text("ip_address"),
    ipAddressHash: varchar("ip_address_hash", { length: 64 }),
    userAgent: text("user_agent"),
    deviceType: varchar("device_type", { length: 16 }).default("unknown").notNull(),
    deviceName: text("device_name"),
    device: text("device"),
    browser: text("browser"),
    country: varchar("country", { length: 8 }),
    activeOrganizationId: varchar("active_organization_id", { length: 26 }).references(() => tenants.id, {
      onDelete: "set null",
    }),
    impersonatedBy: varchar("impersonated_by", { length: 26 }),
    lastActiveAt: tz("last_active_at").defaultNow().notNull(),
    revokedAt: tz("revoked_at"),
    revokeReason: varchar("revoke_reason", { length: 32 }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("ix_sessions_user_id").on(t.userId)],
);

/** Rotating refresh tokens (hash only); a reused revoked token revokes its whole family. */
export const refreshTokens = pgTable(
  "refresh_tokens",
  {
    id: varchar("id", { length: 26 }).primaryKey(),
    userId: varchar("user_id", { length: 26 }).notNull().references(() => users.id, { onDelete: "cascade" }),
    sessionId: varchar("session_id", { length: 26 }).notNull().references(() => sessions.id, { onDelete: "cascade" }),
    tokenFamilyId: varchar("token_family_id", { length: 26 }).notNull(),
    tokenHash: varchar("token_hash", { length: 64 }).notNull().unique("refresh_tokens_token_hash_key"),
    isRevoked: boolean("is_revoked").default(false).notNull(),
    revokedAt: tz("revoked_at"),
    replacedById: varchar("replaced_by_id", { length: 26 }),
    expiresAt: tz("expires_at").notNull(),
    lastUsedAt: tz("last_used_at"),
    createdAt: createdAt(),
  },
  (t) => [
    index("ix_refresh_tokens_session_id").on(t.sessionId),
    index("ix_refresh_tokens_family").on(t.tokenFamilyId),
    index("ix_refresh_tokens_user_id").on(t.userId),
  ],
);

/** Merge of email_verification_tokens + auth_verifications (identifier). */
export const verificationTokens = pgTable(
  "verification_tokens",
  {
    id: varchar("id", { length: 26 }).primaryKey(),
    userId: varchar("user_id", { length: 26 }).references(() => users.id, { onDelete: "cascade" }),
    identifier: text("identifier"),
    purpose: varchar("purpose", { length: 32 }).default("email_verification").notNull(),
    tokenHash: varchar("token_hash", { length: 64 }).notNull().unique("verification_tokens_token_hash_key"),
    expiresAt: tz("expires_at").notNull(),
    verifiedAt: tz("verified_at"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("ix_verification_tokens_identifier").on(t.identifier), index("ix_verification_tokens_user_id").on(t.userId)],
);

export const passwordResetTokens = pgTable(
  "password_reset_tokens",
  {
    id: varchar("id", { length: 26 }).primaryKey(),
    userId: varchar("user_id", { length: 26 }).notNull().references(() => users.id, { onDelete: "cascade" }),
    tokenHash: varchar("token_hash", { length: 64 }).notNull().unique("password_reset_tokens_token_hash_key"),
    expiresAt: tz("expires_at").notNull(),
    usedAt: tz("used_at"),
    createdAt: createdAt(),
  },
  (t) => [index("ix_password_reset_tokens_user_id").on(t.userId)],
);

/** TOTP secret stored encrypted; backup codes stored hashed. */
export const twoFactor = pgTable("two_factor", {
  id: varchar("id", { length: 26 }).primaryKey(),
  userId: varchar("user_id", { length: 26 })
    .notNull()
    .unique("two_factor_user_id_key")
    .references(() => users.id, { onDelete: "cascade" }),
  secret: text("secret").notNull(),
  backupCodes: text("backup_codes").notNull(),
  verified: boolean("verified").default(true).notNull(),
  failedVerificationCount: integer("failed_verification_count").default(0).notNull(),
  lockedUntil: tz("locked_until"),
  /** Last accepted TOTP time step: a code is accepted only for a later step (replay guard). */
  lastStep: integer("last_step").default(0).notNull(),
  createdAt: createdAt(),
});

export const jwks = pgTable("jwks", {
  id: varchar("id", { length: 26 }).primaryKey(),
  publicKey: text("public_key").notNull(),
  privateKey: text("private_key").notNull(),
  alg: text("alg"),
  crv: text("crv"),
  createdAt: createdAt(),
  expiresAt: tz("expires_at"),
});
