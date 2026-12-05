import { Injectable } from "@nestjs/common";
import type { FastifyReply } from "fastify";
import { and, desc, eq, gt, inArray, isNull, lt, or } from "drizzle-orm";
import { accounts, auditLogs, sessions, tenants, twoFactor, users, verificationTokens } from "@/db/schema";
import { TokenService } from "@/core/auth/tokens";
import { TotpService } from "@/core/auth/totp";
import { AuditService } from "@/core/db/audit";
import { newId } from "@/core/db/ids";
import { TxService } from "@/core/db/tx";
import type { SessionUser } from "@/core/http/context";
import { AppError, invalid } from "@/core/http/errors";
import { MailService } from "@/core/mail/mail.service";
import { isEmail } from "@/domain/auth/password";
import { AuthService } from "../auth/auth.service";
import { ago, link, refuse, validImage } from "../workspaces/shared";
import type { ProfileDto } from "./account.dto";

const SECURITY_EVENTS: Record<string, string> = {
  "auth.signed_in": "Signed in", "auth.sign_in_failed": "Failed sign in", "account.password_changed": "Password changed", "account.password_reset": "Password reset",
  "account.mfa_enabled": "Two factor turned on", "account.mfa_disabled": "Two factor turned off", "account.backup_codes_regenerated": "Backup codes regenerated",
  "account.session_revoked": "Signed out a session", "account.sessions_revoked": "Signed out other sessions", "account.email_changed": "Email changed", "member.mfa_reset": "Two factor reset by an admin",
};

const device = (ua: string | null) => {
  const u = ua ?? "";
  const browser = /Edg\//.test(u) ? "Edge" : /Chrome\//.test(u) ? "Chrome" : /Firefox\//.test(u) ? "Firefox" : /Safari\//.test(u) ? "Safari" : "Browser";
  const os = /iPhone|iPad/.test(u) ? "iPhone" : /Android/.test(u) ? "Android" : /Mac OS X/.test(u) ? "macOS" : /Windows/.test(u) ? "Windows" : /Linux/.test(u) ? "Linux" : "device";
  return { name: `${browser} on ${os}`, mobile: /iPhone|Android/.test(u) };
};
const SEC = {
  password: ["Your Komputy password was changed", "Your password was just changed from your account settings."],
  mfaOn: ["Two factor authentication turned on", "Two factor authentication is now protecting your account."],
  mfaOff: ["Two factor authentication turned off", "Two factor authentication was turned off for your account."],
  codes: ["New backup codes created", "New backup codes were created; the old ones no longer work."],
} as const;

/** NA3/NA4/NA5 account pages. Password, MFA and session rules match the original Better Auth setup. */
@Injectable()
export class AccountService {
  constructor(
    private readonly tx: TxService, private readonly auth: AuthService, private readonly totp: TotpService, private readonly tokens: TokenService,
    private readonly mail: MailService, private readonly audit: AuditService,
  ) {}


  async get(u: SessionUser) {
    return this.tx.run(async (tx) => {
      const [row] = await tx.select().from(users).where(eq(users.id, u.id));
      const [pw] = await tx.select({ updatedAt: accounts.updatedAt }).from(accounts).where(and(eq(accounts.userId, u.id), eq(accounts.providerId, "credential")));
      const [tf] = await tx.select({ verified: twoFactor.verified }).from(twoFactor).where(eq(twoFactor.userId, u.id));
      return {
        name: row.name, title: row.title ?? "", email: row.email, emailVerified: row.isEmailVerified, phone: row.phone ?? "", locale: row.locale, timeZone: row.timeZone, numberFormat: row.numberFormat,
        photo: row.avatarData ?? null, mfa: Boolean(tf?.verified), passwordChanged: pw ? ago(pw.updatedAt) : "Never", appearance: (row.appearance ?? {}) as Record<string, unknown>,
      };
    }, { tenantId: null });
  }

  async updateProfile(u: SessionUser, b: ProfileDto) {
    await this.tx.run(async (tx) => {
      await tx.update(users).set({ ...b, updatedAt: new Date() }).where(eq(users.id, u.id));
      await this.audit.record(tx, { action: "account.profile_updated", entity: "user", entityId: u.id, after: { fields: Object.keys(b) } });
    });
    return this.get(u);
  }

  /** NA3 profile photo (null removes it). */
  async setPhoto(u: SessionUser, dataUrl: string | null) {
    const image = dataUrl === null ? null : validImage(dataUrl);
    if (dataUrl !== null && !image) throw invalid({ photo: "Use a PNG, JPEG or WebP image under 200 KB." }, "Use a PNG, JPEG or WebP image under 200 KB.");
    await this.tx.run(async (tx) => {
      await tx.update(users).set({ avatarData: image, image: image ? `/api/account/avatar/${u.id}` : null, updatedAt: new Date() }).where(eq(users.id, u.id));
      await this.audit.record(tx, { action: image ? "account.photo_updated" : "account.photo_removed", entity: "user", entityId: u.id });
    });
    return { photo: image };
  }

  async setAppearance(u: SessionUser, prefs: Record<string, unknown>) {
    await this.tx.run((tx) => tx.update(users).set({ appearance: prefs, updatedAt: new Date() }).where(eq(users.id, u.id)), { tenantId: null });
    return { appearance: prefs };
  }

  /** NA3 change email: confirm from the current inbox (link → POST /auth/verify-email), then the new address verifies. */
  async requestEmailChange(u: SessionUser, newEmail: string) {
    const email = newEmail.trim().toLowerCase();
    if (!isEmail(email)) throw invalid({ email: "Enter a valid email address." });
    await this.tx.run(async (tx) => {
      if (u.tenantId) {
        const [t] = await tx.select({ domains: tenants.allowedDomains }).from(tenants).where(eq(tenants.id, u.tenantId));
        if (t?.domains.length && !t.domains.includes(email.split("@")[1])) throw refuse(`Your workspace allows ${t.domains.map((d) => `@${d}`).join(", ")} only.`, "domain_not_allowed");
      }
      const [taken] = await tx.select({ id: users.id }).from(users).where(and(eq(users.email, email), isNull(users.deletedAt)));
      if (taken) throw refuse("That email is already used by another account.", "email_taken");
      const [me] = await tx.select({ email: users.email }).from(users).where(eq(users.id, u.id));
      const t = this.tokens.newOpaque();
      await tx.insert(verificationTokens).values({ id: newId(), userId: u.id, identifier: email, purpose: "email_change", tokenHash: t.hash, expiresAt: new Date(Date.now() + 864e5) });
      await this.mail.queue(tx, { to: me.email, template: "auth.change_email", data: { newEmail: email, url: link(`/verify-email?token=${t.raw}`) } });
      await this.audit.record(tx, { action: "account.email_change_requested", entity: "user", entityId: u.id, after: { to: email } });
    });
    return { ok: true };
  }

  private async secMail(tx: Parameters<Parameters<TxService["run"]>[0]>[0], u: SessionUser, k: keyof typeof SEC) {
    const [me] = await tx.select({ email: users.email }).from(users).where(eq(users.id, u.id));
    await this.mail.queue(tx, { to: me.email, template: "auth.security", data: { subject: SEC[k][0], message: SEC[k][1], url: link("/account/security") } });
  }

  async changePassword(u: SessionUser, current: string, next: string) {
    await this.auth.assertPassword(next, "next");
    await this.tx.run(async (tx) => {
      if (!(await this.auth.passwordMatches(tx, u.id, current))) throw new AppError(400, "wrong_password", "Your current password is incorrect.", { current: "Your current password is incorrect." });
      await this.auth.setPassword(tx, u.id, next);
      await this.auth.revokeSessions(tx, await this.auth.liveSessionIds(tx, u.id, u.sid), "password_changed"); // revokeOtherSessions
      await this.secMail(tx, u, "password");
      await this.audit.record(tx, { action: "account.password_changed", entity: "user", entityId: u.id });
    });
    return { ok: true };
  }

  /** NA4.2 step 1: password → TOTP URI + backup codes. 2FA turns on only after verifyMfaSetup. */
  async startMfa(u: SessionUser, password: string) {
    return this.tx.run(async (tx) => {
      if (!(await this.auth.passwordMatches(tx, u.id, password))) throw new AppError(400, "wrong_password", "Your password is incorrect.");
      const [cur] = await tx.select().from(twoFactor).where(eq(twoFactor.userId, u.id));
      if (cur?.verified) throw refuse("Two factor authentication is already on.", "mfa_already_on");
      const secret = this.totp.newSecret(), codes = this.totp.backupCodes();
      const values = { secret: this.totp.encrypt(secret), backupCodes: JSON.stringify(codes.hashes), verified: false, lastStep: 0, failedVerificationCount: 0 };
      if (cur) await tx.update(twoFactor).set(values).where(eq(twoFactor.id, cur.id));
      else await tx.insert(twoFactor).values({ id: newId(), userId: u.id, ...values });
      return { uri: this.totp.uri(u.email, secret), secret, backupCodes: codes.codes };
    }, { tenantId: null });
  }

  async verifyMfa(reply: FastifyReply, u: SessionUser, code: string) {
    await this.tx.run(async (tx) => {
      const [cur] = await tx.select().from(twoFactor).where(eq(twoFactor.userId, u.id));
      if (!cur) throw refuse("Start the setup again.", "mfa_not_started");
      const step = this.totp.verify(code.replace(/\s/g, ""), this.totp.decrypt(cur.secret));
      if (step === null) throw new AppError(400, "invalid_code", "That code didn't match. Wait for a new code and try again.");
      await tx.update(twoFactor).set({ verified: true, lastStep: step }).where(eq(twoFactor.id, cur.id));
      await this.secMail(tx, u, "mfaOn");
      await this.audit.record(tx, { action: "account.mfa_enabled", entity: "user", entityId: u.id });
    }, { tenantId: null });
    await this.auth.reissue(reply, u); // mfa claim (and a pending workspace MFA policy) changes now
    return { ok: true };
  }

  async disableMfa(reply: FastifyReply, u: SessionUser, password: string) {
    await this.tx.run(async (tx) => {
      if (!(await this.auth.passwordMatches(tx, u.id, password))) throw new AppError(400, "wrong_password", "Your password is incorrect.");
      await tx.delete(twoFactor).where(eq(twoFactor.userId, u.id));
      await this.secMail(tx, u, "mfaOff");
      await this.audit.record(tx, { action: "account.mfa_disabled", entity: "user", entityId: u.id });
    }, { tenantId: null });
    await this.auth.reissue(reply, u);
    return { ok: true };
  }

  async regenerateCodes(u: SessionUser, password: string) {
    return this.tx.run(async (tx) => {
      if (!(await this.auth.passwordMatches(tx, u.id, password))) throw new AppError(400, "wrong_password", "Your password is incorrect.");
      const [cur] = await tx.select().from(twoFactor).where(and(eq(twoFactor.userId, u.id), eq(twoFactor.verified, true)));
      if (!cur) throw refuse("Turn on two factor authentication first.", "mfa_off");
      const codes = this.totp.backupCodes();
      await tx.update(twoFactor).set({ backupCodes: JSON.stringify(codes.hashes) }).where(eq(twoFactor.id, cur.id));
      await this.secMail(tx, u, "codes");
      await this.audit.record(tx, { action: "account.backup_codes_regenerated", entity: "user", entityId: u.id });
      return { backupCodes: codes.codes };
    }, { tenantId: null });
  }

  /** NA4: live sessions (no tokens leave the server). */
  async sessions(u: SessionUser) {
    const rows = await this.tx.run((tx) => tx.select().from(sessions).where(and(eq(sessions.userId, u.id), isNull(sessions.revokedAt), gt(sessions.expiresAt, new Date()))).orderBy(desc(sessions.updatedAt)), { tenantId: null });
    return rows.map((s) => ({ id: s.id, ...device(s.userAgent), current: s.id === u.sid, lastSeen: s.id === u.sid ? "This device" : ago(s.lastActiveAt), ip: s.ipAddress, location: null }));
  }

  /** G11: my own sign in, MFA, password and session events from the audit log, newest first, cursor = last id. */
  async securityEvents(u: SessionUser, limit: number, cursor?: string) {
    const list = await this.tx.run((tx) => tx.select().from(auditLogs)
      .where(and(or(eq(auditLogs.actorId, u.id), eq(auditLogs.resourceId, u.id)), inArray(auditLogs.action, Object.keys(SECURITY_EVENTS)), cursor ? lt(auditLogs.id, cursor) : undefined))
      .orderBy(desc(auditLogs.id)).limit(limit + 1), { tenantId: null });
    const items = list.slice(0, limit).map((a) => ({ id: a.id, at: a.createdAt.toISOString(), action: a.action, label: SECURITY_EVENTS[a.action] ?? a.action, ip: a.ipAddress, userAgent: a.userAgent }));
    return { items, nextCursor: list.length > limit ? items[items.length - 1].id : null };
  }

  async revokeSession(u: SessionUser, id: string) {
    await this.tx.run(async (tx) => {
      const [s] = await tx.select({ id: sessions.id }).from(sessions).where(and(eq(sessions.id, id), eq(sessions.userId, u.id), isNull(sessions.revokedAt)));
      if (!s) throw refuse("That session already ended.", "session_gone");
      await this.auth.revokeSessions(tx, [s.id], "user_revoked");
      await this.audit.record(tx, { action: "account.session_revoked", entity: "session", entityId: s.id });
    });
    return { ok: true };
  }

  async revokeOthers(u: SessionUser) {
    await this.tx.run(async (tx) => {
      await this.auth.revokeSessions(tx, await this.auth.liveSessionIds(tx, u.id, u.sid), "user_revoked_others");
      await this.audit.record(tx, { action: "account.sessions_revoked", entity: "user", entityId: u.id });
    });
    return { ok: true };
  }

  /** Photo bytes for <img src> (session carries only the short URL). */
  async avatar(userId: string) {
    const [u] = await this.tx.run((tx) => tx.select({ data: users.avatarData }).from(users).where(eq(users.id, userId)), { tenantId: null });
    const m = u?.data ? /^data:(image\/[a-z]+);base64,(.+)$/.exec(u.data) : null;
    return m ? { type: m[1], bytes: Buffer.from(m[2], "base64") } : null;
  }
}
