import { Inject, Injectable, Logger } from "@nestjs/common";
import { createHash } from "node:crypto";
import type { FastifyReply } from "fastify";
import type IORedis from "ioredis";
import { ClsService } from "nestjs-cls";
import { and, desc, eq, gt, inArray, isNull, ne, sql } from "drizzle-orm";
import {
  accounts,
  invitations,
  memberServiceRoles,
  passwordResetTokens,
  refreshTokens,
  sessions,
  staff,
  supportSessions,
  tenantMemberships,
  tenants,
  twoFactor,
  users,
  verificationTokens,
} from "@/db/schema";
import { CookieService } from "@/core/auth/cookies";
import { PasswordService } from "@/core/auth/password";
import { REFRESH_TTL_S, TokenService } from "@/core/auth/tokens";
import { TotpService } from "@/core/auth/totp";
import { AuditService } from "@/core/db/audit";
import type { Tx } from "@/core/db/db";
import { newId } from "@/core/db/ids";
import { TxService } from "@/core/db/tx";
import type { RequestStore, SessionUser } from "@/core/http/context";
import { AppError, invalid, unauthenticated } from "@/core/http/errors";
import { MailService } from "@/core/mail/mail.service";
import { REDIS } from "@/core/queue/redis";
import type {
  EclRole,
  LeasesRole,
  StaffRole,
  WorkspaceRole,
} from "@/domain/auth/policy";
import { idleExpired } from "@/domain/auth/policy";
import { isEmail, passwordOk } from "@/domain/auth/password";
import { entitlementsFor } from "../entitlements/entitlements.read";
import { NotificationsService } from "../notifications/notifications.service";
import {
  fiscalYearEnd,
  initials,
  link,
  provisionWorkspace,
  refuse,
  safeNext,
  type TrialService,
} from "../workspaces/shared";
import type {
  AcceptInviteDto,
  ResetDto,
  SignInDto,
  SignUpDto,
} from "./auth.dto";

const LOCK_AFTER = 5,
  LOCK_MINUTES = 15;
const SESSION_DAYS = 30;
const MFA_TTL_S = 300;
const WEAK = "Use 12+ characters that aren't in known breaches.";
const BREACHED =
  "This password appeared in a data breach. Choose a different one.";
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

type Meta = { ip: string; ua: string };

@Injectable()
export class AuthService {
  private readonly log = new Logger("auth");
  constructor(
    private readonly tx: TxService,
    private readonly tokens: TokenService,
    private readonly cookies: CookieService,
    private readonly pw: PasswordService,
    private readonly totp: TotpService,
    private readonly mail: MailService,
    private readonly audit: AuditService,
    private readonly notes: NotificationsService,
    private readonly cls: ClsService<RequestStore>,
    @Inject(REDIS) private readonly redis: IORedis,
  ) {}

  private meta(): Meta {
    return { ip: this.cls.get("ip") ?? "", ua: this.cls.get("ua") ?? "" };
  }

  // ------------------------------------------------------------------ password helpers
  /** HIBP k-anonymity (original haveIBeenPwned plugin). Fails open when the service is unreachable. */
  async breached(password: string) {
    const h = createHash("sha1").update(password).digest("hex").toUpperCase();
    try {
      const r = await fetch(
        `https://api.pwnedpasswords.com/range/${h.slice(0, 5)}`,
        {
          signal: AbortSignal.timeout(3000),
          headers: { "Add-Padding": "true" },
        },
      );
      if (!r.ok) return false;
      return (await r.text())
        .split("\n")
        .some(
          (l) => l.split(":")[0] === h.slice(5) && Number(l.split(":")[1]) > 0,
        );
    } catch {
      return false;
    }
  }

  /** Throws 422 on `field` when weak or breached. */
  async assertPassword(pw: string, field = "password") {
    if (!passwordOk(pw)) throw invalid({ [field]: WEAK });
    if (await this.breached(pw)) throw invalid({ [field]: BREACHED });
  }

  async passwordMatches(tx: Tx, userId: string, password: string) {
    if (!password) return false;
    const [a] = await tx
      .select({ hash: accounts.password })
      .from(accounts)
      .where(
        and(eq(accounts.userId, userId), eq(accounts.providerId, "credential")),
      );
    return this.pw.verify(a?.hash, password);
  }

  async setPassword(tx: Tx, userId: string, password: string) {
    const hash = await this.pw.hash(password);
    const [a] = await tx
      .select({ id: accounts.id })
      .from(accounts)
      .where(
        and(eq(accounts.userId, userId), eq(accounts.providerId, "credential")),
      );
    if (a)
      await tx
        .update(accounts)
        .set({ password: hash, updatedAt: new Date() })
        .where(eq(accounts.id, a.id));
    else
      await tx
        .insert(accounts)
        .values({
          id: newId(),
          userId,
          accountId: userId,
          providerId: "credential",
          password: hash,
        });
  }

  // ------------------------------------------------------------------ claims + sessions
  /** Claims for one session: active workspace membership, per-service roles, staff role, MFA, authz version. */
  async claims(
    tx: Tx,
    userId: string,
    sid: string,
    tenantId: string | null,
  ): Promise<
    SessionUser & {
      suspended?: boolean;
      mfaPending?: boolean;
      idleSignout?: boolean;
    }
  > {
    const [u] = await tx
      .select({ email: users.email, name: users.name })
      .from(users)
      .where(eq(users.id, userId));
    const [s] = await tx
      .select({ role: staff.role })
      .from(staff)
      .where(eq(staff.userId, userId));
    const [tf] = await tx
      .select({ verified: twoFactor.verified })
      .from(twoFactor)
      .where(eq(twoFactor.userId, userId));
    const base: SessionUser = {
      id: userId,
      sid,
      email: u?.email ?? "",
      name: u?.name ?? "",
      staff: (s?.role ?? null) as StaffRole | null,
      mfa: Boolean(tf?.verified),
      tenantId: null,
      workspaceRole: null,
      services: { ecl: "none", leases: "none" },
      av: 0,
    };
    // Support session (PA9): staff act read-only inside the client workspace while the approved window lasts.
    const [sess] = await tx.select({ support: sessions.impersonatedBy }).from(sessions).where(eq(sessions.id, sid));
    if (sess?.support && base.staff) {
      const [ss] = await tx.select().from(supportSessions).where(and(eq(supportSessions.id, sess.support), eq(supportSessions.staffId, userId), eq(supportSessions.status, "active"), gt(supportSessions.endsAt, new Date())));
      if (ss) {
        const [t] = await tx.select({ av: tenants.authzVersion }).from(tenants).where(eq(tenants.id, ss.tenantId));
        return { ...base, tenantId: ss.tenantId, workspaceRole: "member", services: { ecl: "viewer", leases: "viewer" }, act: userId, av: t?.av ?? 0 };
      }
      await tx.update(sessions).set({ impersonatedBy: null, activeOrganizationId: null }).where(eq(sessions.id, sid));
      return base;
    }
    if (!tenantId) return base;
    const rows = await tx
      .select({
        id: tenantMemberships.id,
        role: tenantMemberships.workspaceRole,
        svc: memberServiceRoles.service,
        svcRole: memberServiceRoles.role,
        requireMfa: tenants.requireMfa,
        idle: tenants.idleSignout,
        status: tenants.status,
        av: tenants.authzVersion,
      })
      .from(tenantMemberships)
      .innerJoin(
        tenants,
        and(
          eq(tenants.id, tenantMemberships.tenantId),
          isNull(tenants.deletedAt),
        ),
      )
      .leftJoin(
        memberServiceRoles,
        eq(memberServiceRoles.membershipId, tenantMemberships.id),
      )
      .where(
        and(
          eq(tenantMemberships.userId, userId),
          eq(tenantMemberships.tenantId, tenantId),
          eq(tenantMemberships.status, "active"),
        ),
      );
    if (!rows.length) return base; // membership removed/disabled since the session picked this workspace
    const t = rows[0];
    if (t.status === "suspended" && !base.staff)
      return { ...base, suspended: true };
    const services = { ecl: "none" as EclRole, leases: "none" as LeasesRole };
    for (const r of rows)
      if (r.svc === "ecl") services.ecl = r.svcRole as EclRole;
      else if (r.svc === "leases") services.leases = r.svcRole as LeasesRole;
    const mfaPending = t.requireMfa && !base.mfa;
    // CA7: until MFA is set up only account pages work (no workspace role in the token).
    return {
      ...base,
      tenantId,
      av: t.av,
      workspaceRole: mfaPending ? null : (t.role as WorkspaceRole),
      services: mfaPending ? { ecl: "none", leases: "none" } : services,
      mfaPending,
      idleSignout: t.idle,
    };
  }

  private async issue(
    tx: Tx,
    reply: FastifyReply,
    sessionId: string,
    userId: string,
    tenantId: string | null,
    family: string,
  ) {
    const raw = this.tokens.newOpaque();
    await tx
      .insert(refreshTokens)
      .values({
        id: newId(),
        userId,
        sessionId,
        tokenFamilyId: family,
        tokenHash: raw.hash,
        expiresAt: new Date(Date.now() + REFRESH_TTL_S * 1000),
      });
    await tx
      .update(sessions)
      .set({ lastActiveAt: new Date() })
      .where(eq(sessions.id, sessionId));
    const {
      suspended: _s,
      mfaPending: _m,
      idleSignout: _i,
      ...claims
    } = await this.claims(tx, userId, sessionId, tenantId);
    this.cookies.set(reply, await this.tokens.signAccess(claims), raw.raw);
    return claims;
  }

  /** New session (sign in, verify email, invite accept). Opens the workspace directly when the person belongs to exactly one. */
  async startSession(tx: Tx, reply: FastifyReply, userId: string) {
    const m = this.meta();
    const ws = await tx
      .select({ tenantId: tenantMemberships.tenantId })
      .from(tenantMemberships)
      .innerJoin(
        tenants,
        and(
          eq(tenants.id, tenantMemberships.tenantId),
          isNull(tenants.deletedAt),
        ),
      )
      .where(
        and(
          eq(tenantMemberships.userId, userId),
          eq(tenantMemberships.status, "active"),
        ),
      )
      .limit(2);
    const prev = await tx
      .select({ ua: sessions.userAgent })
      .from(sessions)
      .where(eq(sessions.userId, userId))
      .limit(50);
    const id = newId();
    await tx.insert(sessions).values({
      id,
      userId,
      expiresAt: new Date(Date.now() + SESSION_DAYS * 864e5),
      ipAddress: m.ip || null,
      userAgent: m.ua || null,
      device: m.ua.slice(0, 120) || null,
      ipAddressHash: m.ip ? sha(m.ip).slice(0, 32) : null,
      activeOrganizationId: ws.length === 1 ? ws[0].tenantId : null,
    });
    await tx
      .update(users)
      .set({ failedLoginCount: 0, lockedUntil: null, lastLoginAt: new Date() })
      .where(eq(users.id, userId));
    // New-device alert (security: always on). Skipped for the very first sign-in.
    if (prev.length && !prev.some((p) => p.ua === m.ua)) {
      const [u] = await tx
        .select({ email: users.email })
        .from(users)
        .where(eq(users.id, userId));
      if (u)
        await this.mail.queue(tx, {
          to: u.email,
          template: "auth.new_device",
          data: {
            device: m.ua.slice(0, 120),
            ip: m.ip,
            time:
              new Date().toISOString().replace("T", " ").slice(0, 16) + " UTC",
            url: link("/account/security"),
          },
        });
    }
    return this.issue(
      tx,
      reply,
      id,
      userId,
      ws.length === 1 ? ws[0].tenantId : null,
      id,
    );
  }

  /** Where to land after sign-in (original lib/actions/auth.ts landing()). */
  landing(c: SessionUser, next?: string) {
    if (c.tenantId) return safeNext(next);
    if (c.staff)
      return next?.startsWith("/platform") ? safeNext(next) : "/platform";
    return `/select-workspace?next=${encodeURIComponent(safeNext(next))}`;
  }

  /** Same session, fresh claims (workspace switch, MFA change, role change seen by the caller). */
  async reissue(
    reply: FastifyReply,
    u: Pick<SessionUser, "id" | "sid">,
    tenantId?: string | null,
  ) {
    return this.tx.run(
      async (tx) => {
        const [s] = await tx
          .select()
          .from(sessions)
          .where(and(eq(sessions.id, u.sid), isNull(sessions.revokedAt)));
        if (!s) throw unauthenticated("Your session ended. Sign in again.");
        const t = tenantId !== undefined ? tenantId : s.activeOrganizationId;
        if (tenantId !== undefined)
          await tx
            .update(sessions)
            .set({ activeOrganizationId: tenantId, updatedAt: new Date() })
            .where(eq(sessions.id, s.id));
        await tx
          .update(refreshTokens)
          .set({ isRevoked: true, revokedAt: new Date() })
          .where(
            and(
              eq(refreshTokens.sessionId, s.id),
              eq(refreshTokens.isRevoked, false),
            ),
          );
        return this.issue(tx, reply, s.id, s.userId, t, s.id);
      },
      { tenantId: null },
    );
  }

  async revokeSessions(tx: Tx, ids: string[], reason: string) {
    if (!ids.length) return;
    await tx
      .update(sessions)
      .set({
        revokedAt: new Date(),
        revokeReason: reason,
        updatedAt: new Date(),
      })
      .where(inArray(sessions.id, ids));
    await tx
      .update(refreshTokens)
      .set({ isRevoked: true, revokedAt: new Date() })
      .where(
        and(
          inArray(refreshTokens.sessionId, ids),
          eq(refreshTokens.isRevoked, false),
        ),
      );
    await this.tokens.denySessions(ids);
  }

  async liveSessionIds(tx: Tx, userId: string, except?: string) {
    const rows = await tx
      .select({ id: sessions.id })
      .from(sessions)
      .where(
        and(
          eq(sessions.userId, userId),
          isNull(sessions.revokedAt),
          gt(sessions.expiresAt, new Date()),
          except ? ne(sessions.id, except) : undefined,
        ),
      );
    return rows.map((r) => r.id);
  }

  // ------------------------------------------------------------------ sign in / MFA
  async signIn(reply: FastifyReply, b: SignInDto) {
    const email = b.email.trim().toLowerCase();
    const fields: Record<string, string> = {};
    if (!isEmail(email)) fields.email = "Enter a valid email address.";
    if (!b.password) fields.password = "Enter your password.";
    if (Object.keys(fields).length) throw invalid(fields);
    return this.tx
      .run(
        async (tx) => {
          const [u] = await tx
            .select()
            .from(users)
            .where(and(eq(users.email, email), isNull(users.deletedAt)))
            .limit(1);
          if (u && !u.isActive)
            throw new AppError(
              403,
              "account_disabled",
              "This account is disabled. Contact your administrator.",
            );
          if (u?.lockedUntil && u.lockedUntil > new Date())
            throw new AppError(
              429,
              "account_locked",
              "Too many attempts. Try again later or reset your password.",
              undefined,
              { lockedUntil: u.lockedUntil.getTime() },
            );
          const ok = u
            ? await this.passwordMatches(tx, u.id, b.password)
            : await this.pw.verify(null, b.password);
          if (!u || !ok) {
            if (!u)
              throw new AppError(
                401,
                "invalid_credentials",
                "Email or password is incorrect.",
                { password: " " },
              );
            const [after] = await tx
              .update(users)
              .set({
                failedLoginCount: sql`${users.failedLoginCount} + 1`,
                lockedUntil: sql`CASE WHEN ${users.failedLoginCount} + 1 >= ${LOCK_AFTER} THEN now() + interval '${sql.raw(String(LOCK_MINUTES))} minutes' ELSE ${users.lockedUntil} END`,
              })
              .where(eq(users.id, u.id))
              .returning({
                failed: users.failedLoginCount,
                lockedUntil: users.lockedUntil,
              });
            await this.audit.record(tx, {
              action: "auth.sign_in_failed",
              entity: "user",
              entityId: u.id,
              tenantId: null,
              after: { email },
            });
            // Committed even though we throw: run the failure write in its own tx below.
            throw Object.assign(
              new AppError(
                401,
                "invalid_credentials",
                "Email or password is incorrect.",
                { password: " " },
                { attemptsLeft: Math.max(0, LOCK_AFTER - after.failed) },
              ),
              { commit: true, lockedUntil: after.lockedUntil },
            );
          }
          if (!u.isEmailVerified)
            throw new AppError(
              403,
              "email_not_verified",
              "Verify your email to sign in.",
              undefined,
              {
                next: `/verify-email-pending?email=${encodeURIComponent(email)}&unverified=1`,
              },
            );
          const [tf] = await tx
            .select({ verified: twoFactor.verified })
            .from(twoFactor)
            .where(eq(twoFactor.userId, u.id));
          if (tf?.verified) {
            const c = this.tokens.newOpaque();
            await this.redis.set(
              `auth:mfa:${c.hash}`,
              JSON.stringify({ userId: u.id, next: b.next ?? "", tries: 0 }),
              "EX",
              MFA_TTL_S,
            );
            return {
              mfaRequired: true,
              challenge: c.raw,
              next: `/sign-in/mfa?next=${encodeURIComponent(safeNext(b.next))}`,
            };
          }
          const claims = await this.startSession(tx, reply, u.id);
          await this.audit.record(tx, {
            action: "auth.signed_in",
            entity: "user",
            entityId: u.id,
            tenantId: claims.tenantId,
          });
          return { mfaRequired: false, next: this.landing(claims, b.next) };
        },
        { tenantId: null },
      )
      .catch(async (e: unknown) => {
        // A failed attempt must count even though the tx rolled back: re-apply the counter outside it.
        if (
          e instanceof AppError &&
          (e as AppError & { commit?: boolean }).commit
        ) {
          const locked = await this.tx.run(
            async (tx) => {
              const [r] = await tx
                .update(users)
                .set({
                  failedLoginCount: sql`${users.failedLoginCount} + 1`,
                  lockedUntil: sql`CASE WHEN ${users.failedLoginCount} + 1 >= ${LOCK_AFTER} THEN now() + interval '${sql.raw(String(LOCK_MINUTES))} minutes' ELSE ${users.lockedUntil} END`,
                })
                .where(and(eq(users.email, email), isNull(users.deletedAt)))
                .returning({
                  failed: users.failedLoginCount,
                  lockedUntil: users.lockedUntil,
                });
              return r;
            },
            { tenantId: null },
          );
          if (locked?.lockedUntil && locked.lockedUntil > new Date())
            throw new AppError(
              429,
              "account_locked",
              "Too many attempts. Try again later or reset your password.",
              undefined,
              { lockedUntil: locked.lockedUntil.getTime() },
            );
          throw new AppError(
            401,
            "invalid_credentials",
            "Email or password is incorrect.",
            { password: " " },
            { attemptsLeft: Math.max(0, LOCK_AFTER - (locked?.failed ?? 0)) },
          );
        }
        throw e;
      });
  }

  /** TOTP or one-time backup code against the sign-in challenge. */
  async verifyMfa(
    reply: FastifyReply,
    b: { challenge: string; code: string; mode: "totp" | "backup" },
  ) {
    const key = `auth:mfa:${this.tokens.hashOpaque(b.challenge)}`;
    const raw = await this.redis.get(key);
    if (!raw)
      throw new AppError(
        401,
        "session_expired",
        "Your sign in expired. Sign in again.",
        undefined,
        { next: "/auth/error?reason=session-expired" },
      );
    const ch = JSON.parse(raw) as {
      userId: string;
      next: string;
      tries: number;
    };
    const code = b.code.replace(/\s/g, "");
    if (!code) throw invalid({ code: "Enter the code." });
    const res = await this.tx.run(
      async (tx) => {
        const ok = await this.checkSecondFactor(tx, ch.userId, code, b.mode);
        if (!ok) return null;
        const claims = await this.startSession(tx, reply, ch.userId);
        await this.audit.record(tx, {
          action: "auth.signed_in",
          entity: "user",
          entityId: ch.userId,
          tenantId: claims.tenantId,
          after: { mfa: b.mode },
        });
        return { next: this.landing(claims, ch.next) };
      },
      { tenantId: null },
    );
    if (!res) {
      if (ch.tries + 1 >= 5) await this.redis.del(key);
      else
        await this.redis.set(
          key,
          JSON.stringify({ ...ch, tries: ch.tries + 1 }),
          "KEEPTTL",
        );
      throw new AppError(
        401,
        "invalid_code",
        b.mode === "backup"
          ? "That backup code isn't valid or was already used."
          : "That code didn't work. Codes refresh every 30 seconds.",
      );
    }
    await this.redis.del(key);
    return res;
  }

  /** TOTP (replay-guarded by time step) or backup code (consumed). */
  async checkSecondFactor(
    tx: Tx,
    userId: string,
    code: string,
    mode: "totp" | "backup",
  ) {
    const [tf] = await tx
      .select()
      .from(twoFactor)
      .where(eq(twoFactor.userId, userId))
      .for("update");
    if (!tf) return false;
    if (mode === "backup") {
      const hashes = JSON.parse(tf.backupCodes || "[]") as string[];
      const h = sha(code.toLowerCase().replace(/-/g, ""));
      if (!hashes.includes(h)) return false;
      await tx
        .update(twoFactor)
        .set({ backupCodes: JSON.stringify(hashes.filter((x) => x !== h)) })
        .where(eq(twoFactor.id, tf.id));
      return true;
    }
    const step = this.totp.verify(code, this.totp.decrypt(tf.secret));
    if (step === null || step <= tf.lastStep) return false;
    await tx
      .update(twoFactor)
      .set({ lastStep: step })
      .where(eq(twoFactor.id, tf.id));
    return true;
  }

  // ------------------------------------------------------------------ sign up / verify
  async signUp(b: SignUpDto) {
    const name = b.name.trim(),
      email = b.email.trim().toLowerCase(),
      company = b.company.trim();
    const services = [...new Set(b.services)].filter(
      (s): s is TrialService => s === "ecl" || s === "leases",
    );
    const fields: Record<string, string> = {};
    if (name.length < 2) fields.name = "Enter your full name.";
    if (!isEmail(email)) fields.email = "Enter a valid email address.";
    if (!passwordOk(b.password)) fields.password = WEAK;
    if (company.length < 2) fields.company = "Enter your company name.";
    if (!b.country?.trim()) fields.country = "Choose your country.";
    if (!services.length)
      fields.service = "Choose at least one service to try.";
    if (!b.terms)
      fields.terms = "You must agree to the Terms and Privacy Policy.";
    if (Object.keys(fields).length) throw invalid(fields);
    const next = `/verify-email-pending?email=${encodeURIComponent(email)}`;
    if (
      !(await this.tx.run(
        async (tx) =>
          (
            await tx
              .select({ id: users.id })
              .from(users)
              .where(and(eq(users.email, email), isNull(users.deletedAt)))
          ).length,
        { tenantId: null },
      )) &&
      (await this.breached(b.password))
    )
      throw invalid({ password: BREACHED });
    await this.tx.run(
      async (tx) => {
        const [existing] = await tx
          .select({ id: users.id })
          .from(users)
          .where(and(eq(users.email, email), isNull(users.deletedAt)));
        if (existing) {
          // No account enumeration: same next screen; the owner of the address gets told instead.
          await this.mail.queue(tx, {
            to: email,
            template: "auth.signup_exists",
            data: { url: link("/sign-in") },
          });
          return;
        }
        const userId = newId();
        await tx
          .insert(users)
          .values({ id: userId, email, name, isEmailVerified: false });
        await this.setPassword(tx, userId, b.password);
        const ws = await provisionWorkspace(tx, {
          userId,
          name: company,
          country: b.country.trim(),
          currency: b.currency || "USD",
          fiscalYearEnd: fiscalYearEnd(b.fye),
          services,
          emailDomain: email.split("@")[1],
        });
        await this.sendVerification(tx, userId, email, name);
        await this.audit.record(tx, {
          action: "workspace.created",
          entity: "workspace",
          entityId: ws.tenantId,
          tenantId: ws.tenantId,
          after: { via: "sign-up", services, size: b.size ?? "" },
        });
      },
      { tenantId: null },
    );
    return { next };
  }

  private async sendVerification(
    tx: Tx,
    userId: string,
    email: string,
    name: string,
  ) {
    const t = this.tokens.newOpaque();
    await tx
      .insert(verificationTokens)
      .values({
        id: newId(),
        userId,
        identifier: email,
        purpose: "email_verification",
        tokenHash: t.hash,
        expiresAt: new Date(Date.now() + 864e5),
      });
    await this.mail.queue(tx, {
      to: email,
      template: "auth.verify_email",
      data: { name, url: link(`/verify-email?token=${t.raw}`) },
    });
  }

  async resendVerification(email: string) {
    const e = email.trim().toLowerCase();
    if (!isEmail(e)) throw invalid({ email: "Enter a valid email address." });
    await this.tx.run(
      async (tx) => {
        const [u] = await tx
          .select()
          .from(users)
          .where(and(eq(users.email, e), isNull(users.deletedAt)));
        if (u && !u.isEmailVerified)
          await this.sendVerification(tx, u.id, u.email, u.name); // silent otherwise: no enumeration
      },
      { tenantId: null },
    );
    return { message: "Sent again." };
  }

  /** Verifies, sends the welcome email, signs the person in (original autoSignInAfterVerification). Also confirms email changes. */
  async verifyEmail(reply: FastifyReply, token: string) {
    return this.tx.run(
      async (tx) => {
        const [v] = await tx
          .select()
          .from(verificationTokens)
          .where(
            and(
              eq(verificationTokens.tokenHash, this.tokens.hashOpaque(token)),
              isNull(verificationTokens.verifiedAt),
              gt(verificationTokens.expiresAt, new Date()),
            ),
          );
        if (!v?.userId)
          throw new AppError(
            400,
            "invalid_token",
            "This link is invalid or has expired.",
          );
        await tx
          .update(verificationTokens)
          .set({ verifiedAt: new Date(), updatedAt: new Date() })
          .where(eq(verificationTokens.id, v.id));
        const [u] = await tx.select().from(users).where(eq(users.id, v.userId));
        if (v.purpose === "email_change") {
          // Confirmed from the current inbox: switch the address, then the new inbox verifies it.
          const [taken] = await tx
            .select({ id: users.id })
            .from(users)
            .where(
              and(eq(users.email, v.identifier!), isNull(users.deletedAt)),
            );
          if (taken)
            throw refuse(
              "That email is already used by another account.",
              "email_taken",
            );
          await tx
            .update(users)
            .set({
              email: v.identifier!,
              isEmailVerified: false,
              updatedAt: new Date(),
            })
            .where(eq(users.id, u.id));
          await this.sendVerification(tx, u.id, v.identifier!, u.name);
          await this.audit.record(tx, {
            action: "account.email_changed",
            entity: "user",
            entityId: u.id,
            tenantId: null,
            after: { email: v.identifier },
          });
          return { next: "/account/profile?email=changed" };
        }
        const first = !u.isEmailVerified;
        await tx
          .update(users)
          .set({ isEmailVerified: true, updatedAt: new Date() })
          .where(eq(users.id, u.id));
        if (first)
          await this.mail.queue(tx, {
            to: u.email,
            template: "auth.welcome",
            data: { name: u.name, url: link("/select-workspace") },
          });
        const claims = await this.startSession(tx, reply, u.id);
        return {
          next: claims.tenantId
            ? "/verify-email?verified=1"
            : this.landing(claims),
        };
      },
      { tenantId: null },
    );
  }

  // ------------------------------------------------------------------ forgot / reset
  async forgot(email: string) {
    const e = email.trim().toLowerCase();
    if (!isEmail(e)) throw invalid({ email: "Enter a valid email address." });
    await this.tx.run(
      async (tx) => {
        const [u] = await tx
          .select()
          .from(users)
          .where(
            and(
              eq(users.email, e),
              isNull(users.deletedAt),
              eq(users.isActive, true),
            ),
          );
        if (!u) return;
        const t = this.tokens.newOpaque();
        await tx
          .insert(passwordResetTokens)
          .values({
            id: newId(),
            userId: u.id,
            tokenHash: t.hash,
            expiresAt: new Date(Date.now() + 3600e3),
          });
        await this.mail.queue(tx, {
          to: u.email,
          template: "auth.reset_password",
          data: { url: link(`/reset-password?token=${t.raw}`) },
        });
      },
      { tenantId: null },
    );
    return { message: e }; // same answer whether or not the account exists
  }

  async reset(b: ResetDto) {
    if (!b.token)
      throw new AppError(
        400,
        "invalid_token",
        "This reset link is invalid or has expired.",
      );
    const fields: Record<string, string> = {};
    if (!passwordOk(b.password)) fields.password = WEAK;
    if (b.password !== b.confirm) fields.confirm = "Passwords don't match.";
    if (Object.keys(fields).length) throw invalid(fields);
    if (await this.breached(b.password)) throw invalid({ password: BREACHED });
    await this.tx.run(
      async (tx) => {
        const [r] = await tx
          .select()
          .from(passwordResetTokens)
          .where(
            and(
              eq(
                passwordResetTokens.tokenHash,
                this.tokens.hashOpaque(b.token),
              ),
              isNull(passwordResetTokens.usedAt),
              gt(passwordResetTokens.expiresAt, new Date()),
            ),
          );
        if (!r)
          throw new AppError(
            400,
            "invalid_token",
            "This reset link is invalid or has expired.",
          );
        await tx
          .update(passwordResetTokens)
          .set({ usedAt: new Date() })
          .where(eq(passwordResetTokens.id, r.id));
        await this.setPassword(tx, r.userId, b.password);
        await tx
          .update(users)
          .set({ failedLoginCount: 0, lockedUntil: null })
          .where(eq(users.id, r.userId));
        await this.revokeSessions(
          tx,
          await this.liveSessionIds(tx, r.userId),
          "password_reset",
        ); // revokeSessionsOnPasswordReset
        const [u] = await tx
          .select({ email: users.email })
          .from(users)
          .where(eq(users.id, r.userId));
        await this.mail.queue(tx, {
          to: u.email,
          template: "auth.password_reset_done",
          data: { url: link("/forgot-password") },
        });
        await this.audit.record(tx, {
          action: "account.password_reset",
          entity: "user",
          entityId: r.userId,
          tenantId: null,
        });
      },
      { tenantId: null },
    );
    return { ok: true };
  }

  // ------------------------------------------------------------------ refresh / sign out / session / step-up
  /** Rotation; a reused (already rotated) token revokes its whole family (= the session). */
  async refresh(reply: FastifyReply, raw: string | undefined) {
    if (!raw) throw unauthenticated();
    const hash = this.tokens.hashOpaque(raw);
    const out = await this.tx.run(
      async (tx) => {
        const [rt] = await tx
          .select()
          .from(refreshTokens)
          .where(eq(refreshTokens.tokenHash, hash))
          .for("update");
        if (!rt) return { error: "unknown" as const };
        if (rt.isRevoked || rt.expiresAt < new Date()) {
          if (rt.isRevoked && rt.replacedById) {
            const fam = await tx
              .select({ sid: refreshTokens.sessionId })
              .from(refreshTokens)
              .where(eq(refreshTokens.tokenFamilyId, rt.tokenFamilyId));
            await this.revokeSessions(
              tx,
              [...new Set(fam.map((f) => f.sid))],
              "refresh_reuse",
            );
            this.log.warn({
              event: "auth.refresh_reuse",
              sessionId: rt.sessionId,
            });
            return { error: "reuse" as const };
          }
          return { error: "expired" as const };
        }
        const [s] = await tx
          .select()
          .from(sessions)
          .where(eq(sessions.id, rt.sessionId));
        if (!s || s.revokedAt || s.expiresAt < new Date())
          return { error: "expired" as const };
        const [u] = await tx
          .select({ active: users.isActive, deleted: users.deletedAt })
          .from(users)
          .where(eq(users.id, s.userId));
        if (!u?.active || u.deleted) {
          await this.revokeSessions(tx, [s.id], "user_disabled");
          return { error: "expired" as const };
        }
        // CA7 workspace policy: sessions older than the workspace's limit end here (staff keep the platform-wide limit).
        if (s.activeOrganizationId) {
          const [t] = await tx
            .select({ hours: tenants.sessionTimeoutHours, idle: tenants.idleSignout })
            .from(tenants)
            .where(eq(tenants.id, s.activeOrganizationId));
          const [st] = await tx
            .select({ role: staff.role })
            .from(staff)
            .where(eq(staff.userId, s.userId));
          if (
            t &&
            !st &&
            Date.now() - s.createdAt.getTime() > t.hours * 3600e3
          ) {
            await this.revokeSessions(tx, [s.id], "workspace_timeout");
            return { error: "expired" as const };
          }
          if (t?.idle && idleExpired(s.lastActiveAt)) {
            await this.revokeSessions(tx, [s.id], "idle");
            return { error: "expired" as const };
          }
        }
        const next = newId();
        await tx
          .update(refreshTokens)
          .set({
            isRevoked: true,
            revokedAt: new Date(),
            replacedById: next,
            lastUsedAt: new Date(),
          })
          .where(eq(refreshTokens.id, rt.id));
        const fresh = this.tokens.newOpaque();
        await tx
          .insert(refreshTokens)
          .values({
            id: next,
            userId: s.userId,
            sessionId: s.id,
            tokenFamilyId: rt.tokenFamilyId,
            tokenHash: fresh.hash,
            expiresAt: new Date(Date.now() + REFRESH_TTL_S * 1000),
          });
        await tx
          .update(sessions)
          .set({ lastActiveAt: new Date(), updatedAt: new Date() })
          .where(eq(sessions.id, s.id));
        const {
          suspended: _s,
          mfaPending: _m,
          idleSignout: _i,
          ...claims
        } = await this.claims(tx, s.userId, s.id, s.activeOrganizationId);
        return {
          access: await this.tokens.signAccess(claims),
          refresh: fresh.raw,
        };
      },
      { tenantId: null },
    );
    if ("error" in out) {
      this.cookies.clear(reply);
      throw unauthenticated(
        out.error === "reuse"
          ? "Session revoked"
          : "Your session ended. Sign in again.",
      );
    }
    this.cookies.set(reply, out.access!, out.refresh);
    return { ok: true };
  }

  /** `raw`: the refresh cookie. It names the session when the access cookie has expired, which is usual after idling. */
  async signOut(reply: FastifyReply, u: SessionUser | null, raw?: string, reason?: string) {
    await this.tx.run(
      async (tx) => {
        let sid = u?.sid;
        if (!sid && raw) {
          const [rt] = await tx
            .select({ sid: refreshTokens.sessionId })
            .from(refreshTokens)
            .where(
              and(
                eq(refreshTokens.tokenHash, this.tokens.hashOpaque(raw)),
                eq(refreshTokens.isRevoked, false),
              ),
            );
          sid = rt?.sid;
        }
        if (sid)
          await this.revokeSessions(tx, [sid], reason === "idle" ? "idle" : "sign_out");
      },
      { tenantId: null },
    );
    this.cookies.clear(reply);
    return {
      next: reason === "idle" ? "/sign-in?expired=1" : "/sign-in?signed-out=1",
    };
  }

  /** Who am I + active workspace (shell, pickers, guards in the web proxy). */
  async session(u: SessionUser) {
    return this.tx.run(
      async (tx) => {
        const [s] = await tx
          .select({ org: sessions.activeOrganizationId })
          .from(sessions)
          .where(eq(sessions.id, u.sid));
        const c = await this.claims(tx, u.id, u.sid, s?.org ?? null);
        const [row] = await tx
          .select({
            image: users.avatarData,
            title: users.title,
            verified: users.isEmailVerified,
          })
          .from(users)
          .where(eq(users.id, u.id));
        let workspace = null;
        let policy: { requireMfa: boolean } | null = null;
        if (c.tenantId) {
          const [t] = await tx
            .select()
            .from(tenants)
            .where(eq(tenants.id, c.tenantId));
          const ents = (await entitlementsFor(tx, [t.id])).get(t.id) ?? [];
          policy = { requireMfa: t.requireMfa };
          workspace = {
            id: t.id,
            name: t.name,
            legalName: t.legalName ?? t.name,
            initial: t.name.trim()[0]?.toUpperCase() ?? "W",
            logo: t.logo ?? undefined,
            country: t.country ?? "",
            currency: t.currency,
            entitlements: ents,
            status: t.status,
          };
        }
        return {
          user: {
            id: u.id,
            name: c.name,
            email: c.email,
            initials: initials(c.name),
            title: row?.title ?? undefined,
            image: row?.image ?? null,
            emailVerified: Boolean(row?.verified),
            mfa: c.mfa,
            staff: c.staff,
          },
          workspace,
          workspaceRole: c.workspaceRole,
          services: c.services,
          mfaPending: Boolean(c.mfaPending),
          suspended: Boolean(c.suspended),
          idleSignout: c.idleSignout ?? false,
          supportSession: await this.liveSupport(tx, u),
          policy,
        };
      },
      { tenantId: null },
    );
  }

  /** Live support session details for the banner (staff inside a client workspace). */
  private async liveSupport(tx: Tx, u: SessionUser) {
    if (!u.act) return null;
    const [ss] = await tx
      .select({ s: supportSessions, by: users.name })
      .from(sessions)
      .innerJoin(supportSessions, eq(supportSessions.id, sessions.impersonatedBy))
      .innerJoin(users, eq(users.id, supportSessions.staffId))
      .where(eq(sessions.id, u.sid));
    if (!ss) return null;
    const [ap] = ss.s.decidedBy ? await tx.select({ name: users.name }).from(users).where(eq(users.id, ss.s.decidedBy)) : [];
    return { by: ss.by, until: ss.s.endsAt?.toISOString() ?? "", approvedBy: ap?.name ?? "Workspace policy" };
  }

  /** Step-up token (5 min) for dangerous actions: password, or TOTP code when MFA is on. */
  async stepUp(u: SessionUser, b: { password?: string; code?: string }) {
    const ok = await this.tx.run(
      async (tx) =>
        b.password
          ? this.passwordMatches(tx, u.id, b.password)
          : b.code
            ? this.checkSecondFactor(
                tx,
                u.id,
                b.code.replace(/\s/g, ""),
                "totp",
              )
            : false,
      { tenantId: null },
    );
    if (!ok)
      throw new AppError(
        401,
        "step_up_failed",
        b.code
          ? "That code didn't work. Codes refresh every 30 seconds."
          : "Your password is incorrect.",
      );
    return { token: await this.tokens.signStepUp(u), expiresIn: 300 };
  }

  /** Staff enter an approved, running support session: the token gets `act` + the client tenant (writes refused by AuthGuard). */
  async enterSupport(reply: FastifyReply, u: SessionUser, supportId: string) {
    if (!u.staff) throw new AppError(403, "forbidden", "Only Komputy staff can use support sessions.");
    return this.tx.run(async (tx) => {
      const [ss] = await tx.select().from(supportSessions).where(and(eq(supportSessions.id, supportId), eq(supportSessions.staffId, u.id)));
      if (!ss || ss.status !== "active" || !ss.endsAt || ss.endsAt < new Date()) throw refuse("This support session isn't active. Ask the client to approve it first.", "support_not_active");
      await tx.update(sessions).set({ impersonatedBy: ss.id, activeOrganizationId: ss.tenantId, updatedAt: new Date() }).where(eq(sessions.id, u.sid));
      await tx.update(refreshTokens).set({ isRevoked: true, revokedAt: new Date() }).where(and(eq(refreshTokens.sessionId, u.sid), eq(refreshTokens.isRevoked, false)));
      await this.issue(tx, reply, u.sid, u.id, ss.tenantId, u.sid);
      await this.audit.record(tx, { action: "support.entered", entity: "support_session", entityId: ss.id, tenantId: ss.tenantId, after: { minutes: ss.minutes } });
      return { next: "/hub", endsAt: ss.endsAt.toISOString() };
    }, { tenantId: null });
  }

  async exitSupport(reply: FastifyReply, u: SessionUser) {
    await this.tx.run((tx) => tx.update(sessions).set({ impersonatedBy: null, activeOrganizationId: null, updatedAt: new Date() }).where(eq(sessions.id, u.sid)), { tenantId: null });
    await this.reissue(reply, u, null);
    return { next: "/platform" };
  }

  // ------------------------------------------------------------------ invites (A6)
  async invitePreview(id: string) {
    return this.tx.run(
      async (tx) => {
        const [row] = await tx
          .select({
            inv: invitations,
            tenant: tenants.name,
            inviter: users.name,
            inviterEmail: users.email,
          })
          .from(invitations)
          .innerJoin(tenants, eq(tenants.id, invitations.tenantId))
          .innerJoin(users, eq(users.id, invitations.invitedByUserId))
          .where(eq(invitations.id, id))
          .limit(1);
        if (!row) return null;
        const [existing] = await tx
          .select({ id: users.id })
          .from(users)
          .where(
            and(
              eq(users.email, row.inv.email.toLowerCase()),
              isNull(users.deletedAt),
            ),
          )
          .limit(1);
        const sr = (row.inv.serviceRoles ?? {}) as Record<string, string>;
        return {
          id: row.inv.id,
          email: row.inv.email,
          tenant: row.tenant,
          inviter: row.inviter,
          inviterEmail: row.inviterEmail,
          inviterInitials: initials(row.inviter),
          workspaceRole: row.inv.workspaceRole as WorkspaceRole,
          serviceRoles: { ecl: sr.ecl ?? "none", leases: sr.leases ?? "none" },
          usable:
            row.inv.status === "pending" && row.inv.expiresAt > new Date(),
          existingAccount: Boolean(existing),
        };
      },
      { tenantId: null },
    );
  }

  async acceptInvite(
    reply: FastifyReply,
    id: string,
    b: AcceptInviteDto,
    caller: SessionUser | null,
  ) {
    const expired = () =>
      refuse(
        "This invite has expired or was already used. Ask your administrator for a new one.",
        "invite_unusable",
      );
    if (b.mode === "new") {
      const fields: Record<string, string> = {};
      if ((b.name ?? "").trim().length < 2)
        fields.name = "Enter your full name.";
      if (!passwordOk(b.password ?? "")) fields.password = WEAK;
      if (!b.terms)
        fields.terms = "You must agree to the Terms and Privacy Policy.";
      if (Object.keys(fields).length) throw invalid(fields);
      if (await this.breached(b.password!))
        throw invalid({ password: BREACHED });
    }
    const res = await this.tx.run(
      async (tx) => {
        const [inv] = await tx
          .select()
          .from(invitations)
          .where(eq(invitations.id, id))
          .for("update");
        if (!inv || inv.status !== "pending" || inv.expiresAt < new Date())
          throw expired();
        let userId = caller?.id ?? null;
        let sessionReady = Boolean(caller);
        if (b.mode === "new") {
          const [exists] = await tx
            .select({ id: users.id })
            .from(users)
            .where(
              and(
                eq(users.email, inv.email.toLowerCase()),
                isNull(users.deletedAt),
              ),
            );
          if (exists)
            throw refuse(
              "An account with this email already exists. Sign in to accept the invite.",
              "account_exists",
            );
          userId = newId();
          // The invite link reached this inbox, which proves the address: no second verification email.
          await tx
            .insert(users)
            .values({
              id: userId,
              email: inv.email.toLowerCase(),
              name: b.name!.trim(),
              isEmailVerified: true,
            });
          await this.setPassword(tx, userId, b.password!);
          sessionReady = false;
        }
        if (!userId)
          return {
            next: `/sign-in?next=${encodeURIComponent(`/invite/${id}`)}`,
          };
        const [u] = await tx
          .select({ email: users.email, name: users.name })
          .from(users)
          .where(eq(users.id, userId));
        if (u.email.toLowerCase() !== inv.email.toLowerCase())
          throw refuse(
            `This invite is for ${inv.email}. Sign out and sign in with that address.`,
            "invite_wrong_account",
          );
        const [m] = await tx
          .select()
          .from(tenantMemberships)
          .where(
            and(
              eq(tenantMemberships.tenantId, inv.tenantId),
              eq(tenantMemberships.userId, userId),
            ),
          );
        const membershipId = m?.id ?? newId();
        if (m)
          await tx
            .update(tenantMemberships)
            .set({
              status: "active",
              workspaceRole: inv.workspaceRole,
              role: inv.role,
              updatedAt: new Date(),
            })
            .where(eq(tenantMemberships.id, m.id));
        else
          await tx
            .insert(tenantMemberships)
            .values({
              id: membershipId,
              tenantId: inv.tenantId,
              userId,
              workspaceRole: inv.workspaceRole,
              role: inv.role,
              status: "active",
            });
        // Owner invite from staff (PA2 "create workspace"): the previous owner role, if any, is not touched here.
        await tx
          .update(invitations)
          .set({
            status: "accepted",
            acceptedAt: new Date(),
            updatedAt: new Date(),
          })
          .where(eq(invitations.id, inv.id));
        const roles = (inv.serviceRoles ?? {}) as Record<string, string>;
        for (const [service, role] of Object.entries(roles))
          if (role && role !== "none")
            await tx
              .insert(memberServiceRoles)
              .values({
                id: newId(),
                tenantId: inv.tenantId,
                membershipId,
                service,
                role,
              })
              .onConflictDoNothing();
        const label =
          Object.entries(roles)
            .filter(([, r]) => r && r !== "none")
            .map(([s, r]) => `${s === "ecl" ? "ECL" : "Leases"} ${r}`)
            .join(" · ") || "No service roles yet";
        const who = u.name ?? inv.email;
        const notified = await this.notes.notify(
          tx,
          (await this.notes.workspaceAdmins(tx, inv.tenantId)).filter(
            (x) => x !== userId,
          ),
          {
            event: "joined",
            kind: "workspace",
            tenantId: inv.tenantId,
            title: `${who} joined the workspace`,
            body: label,
            href: "/admin/members",
            email: {
              subject: `${who} joined your workspace`,
              message: {
                preview: "New member",
                headline: `${who} joined`,
                paragraphs: [`${who} accepted their invite.`],
                cta: { label: "View members", href: link("/admin/members") },
              },
            },
          },
        );
        await this.audit.record(tx, {
          action: "member.joined",
          entity: "membership",
          entityId: membershipId,
          tenantId: inv.tenantId,
          after: { invitationId: inv.id, roles, email: inv.email },
        });
        if (sessionReady && caller) {
          await tx
            .update(sessions)
            .set({ activeOrganizationId: inv.tenantId, updatedAt: new Date() })
            .where(eq(sessions.id, caller.sid));
          await this.issue(
            tx,
            reply,
            caller.sid,
            userId,
            inv.tenantId,
            caller.sid,
          );
        } else {
          const c = await this.startSession(tx, reply, userId);
          if (c.tenantId !== inv.tenantId) {
            const [s] = await tx
              .select({ id: sessions.id })
              .from(sessions)
              .where(eq(sessions.userId, userId))
              .orderBy(desc(sessions.createdAt))
              .limit(1);
            await tx
              .update(sessions)
              .set({ activeOrganizationId: inv.tenantId })
              .where(eq(sessions.id, s.id));
            await this.issue(tx, reply, s.id, userId, inv.tenantId, s.id);
          }
        }
        return { next: "/hub", notified };
      },
      { tenantId: null },
    );
    if ("notified" in res && res.notified)
      await this.notes.pushed(res.notified);
    return { next: res.next };
  }
}
