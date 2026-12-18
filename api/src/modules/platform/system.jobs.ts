// System crons (plan §4.3) for areas whose module owners don't schedule them; ported from web app/api/cron/[job] and engine platform/jobs.py.
import { Inject, Injectable, Logger } from "@nestjs/common";
import { and, desc, eq, gt, inArray, isNull, lt, or, sql } from "drizzle-orm";
import {
  auditLogs,
  eclRuns,
  emailOutbox,
  entitlements,
  idempotencyKeys,
  invitations,
  notificationPreferences,
  outbox,
  passwordResetTokens,
  refreshTokens,
  sessions,
  supportSessions,
  tenants,
  userNotifications,
  users,
  verificationTokens,
} from "@/db/schema";
import { ENV, type Env } from "@/core/config/env";
import { AuditService } from "@/core/db/audit";
import { DB, type Db } from "@/core/db/db";
import { OutboxService } from "@/core/db/outbox";
import { TxService } from "@/core/db/tx";
import { MailService } from "@/core/mail/mail.service";
import { Cron } from "@/core/queue/queues";
import { QueueService } from "@/core/queue/queues";
import {
  bumpAuthz,
  NAME,
  notifyUsers,
  workspaceAdmins,
  type Svc,
} from "./platform.notify";

const DAY = 864e5;
const STUCK = [
  "validating",
  "queued",
  "computing",
  "pd_running",
  "lgd_running",
  "ead_running",
] as const;

@Injectable()
export class SystemJobs {
  private readonly log = new Logger("cron");
  constructor(
    private readonly tx: TxService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
    private readonly mail: MailService,
    private readonly queues: QueueService,
    @Inject(DB) private readonly db: Db,
    @Inject(ENV) private readonly env: Env,
  ) {}

  /** Expired/revoked auth artefacts and stale idempotency keys; pending invites past expiry → expired. */
  @Cron("auth.cleanup", "0 * * * *")
  async authCleanup() {
    const now = new Date(),
      old = new Date(now.getTime() - 30 * DAY);
    return this.tx.runAsSystem(async (tx) => {
      const s = await tx
        .delete(sessions)
        .where(or(lt(sessions.expiresAt, now), lt(sessions.revokedAt, old)))
        .returning({ id: sessions.id });
      const r = await tx
        .delete(refreshTokens)
        .where(
          or(
            lt(refreshTokens.expiresAt, now),
            lt(refreshTokens.revokedAt, old),
          ),
        )
        .returning({ id: refreshTokens.id });
      const v = await tx
        .delete(verificationTokens)
        .where(lt(verificationTokens.expiresAt, old))
        .returning({ id: verificationTokens.id });
      const p = await tx
        .delete(passwordResetTokens)
        .where(lt(passwordResetTokens.expiresAt, now))
        .returning({ id: passwordResetTokens.id });
      const k = await tx
        .delete(idempotencyKeys)
        .where(lt(idempotencyKeys.createdAt, new Date(now.getTime() - DAY)))
        .returning({ key: idempotencyKeys.key });
      const i = await tx
        .update(invitations)
        .set({ status: "expired", updatedAt: now })
        .where(
          and(
            eq(invitations.status, "pending"),
            lt(invitations.expiresAt, now),
          ),
        )
        .returning({ id: invitations.id });
      return {
        sessions: s.length,
        refreshTokens: r.length,
        verifications: v.length,
        resets: p.length,
        idempotencyKeys: k.length,
        invitesExpired: i.length,
      };
    });
  }

  /** Safety net for email: rows that failed (BullMQ retries spent) with attempts left get a fresh email.send; pending rows are covered by the outbox. */
  @Cron("email.dispatch", "*/5 * * * *")
  async emailDispatch() {
    const cutoff = new Date(Date.now() - 10 * 6e4);
    return this.tx.runAsSystem(async (tx) => {
      const rows = await tx
        .select({ id: emailOutbox.id })
        .from(emailOutbox)
        .where(
          and(
            eq(emailOutbox.status, "failed"),
            lt(emailOutbox.dispatchAttempts, 5),
            lt(emailOutbox.createdAt, cutoff),
            // not already waiting in the outbox
            sql`not exists (select 1 from ${outbox} where ${outbox.type} = 'email.send' and ${outbox.sentAt} is null and ${outbox.payload}->>'emailId' = ${emailOutbox.id})`,
          ),
        )
        .limit(200);
      for (const r of rows)
        await this.outbox.add(tx, {
          type: "email.send",
          payload: { emailId: r.id },
        });
      return { requeued: rows.length };
    });
  }

  /** Trials past their end → trial-expired (view only), admins told by notice + email. */
  @Cron("entitlements.expire", "*/5 * * * *")
  async entitlementsExpire() {
    const now = new Date();
    return this.tx.runAsSystem(async (tx) => {
      const trials = await tx
        .update(entitlements)
        .set({ state: "trial-expired", updatedAt: now })
        .where(
          and(
            eq(entitlements.state, "trial"),
            lt(entitlements.trialEndsAt, now),
          ),
        )
        .returning({
          id: entitlements.id,
          tenantId: entitlements.tenantId,
          service: entitlements.service,
        });
      for (const tenantId of new Set(trials.map((t) => t.tenantId)))
        await bumpAuthz(tx, tenantId);
      for (const t of trials) {
        const name = NAME[t.service as Svc] ?? t.service;
        await notifyUsers(
          tx,
          this.mail,
          t.tenantId,
          await workspaceAdmins(tx, t.tenantId),
          {
            kind: "access",
            title: `Your ${name} trial ended`,
            body: "Your data stays available view only. Request full access to keep working.",
            href: "/admin/plan",
            action: "Request access",
          },
          this.env.APP_URL,
        );
        await this.audit.record(tx, {
          action: "trial.expired",
          entity: "entitlement",
          entityId: t.id,
          tenantId: t.tenantId,
          after: { service: t.service },
        });
      }
      return { trialsExpired: trials.length };
    });
  }

  /** Trial ends within 3 days → one reminder per entitlement (dedupe via the audit trail). 06:00 UTC = 08:00 Kigali. */
  @Cron("entitlements.trial_reminders", "0 6 * * *")
  async trialReminders() {
    const now = new Date(),
      in3 = new Date(now.getTime() + 3 * DAY);
    const ending = await this.tx.runAsSystem((tx) => tx
      .select({ e: entitlements, tenant: tenants.name })
      .from(entitlements)
      .innerJoin(tenants, eq(tenants.id, entitlements.tenantId))
      .where(
        and(
          eq(entitlements.state, "trial"),
          lt(entitlements.trialEndsAt, in3),
          isNull(tenants.deletedAt),
        ),
      ));
    let reminded = 0;
    for (const { e, tenant } of ending) {
      const [sent] = await this.tx.runAsSystem((tx) => tx
        .select({ id: auditLogs.id })
        .from(auditLogs)
        .where(
          and(
            eq(auditLogs.action, "trial.reminder_sent"),
            eq(auditLogs.resourceId, e.id),
          ),
        ));
      if (sent) continue;
      const name = NAME[e.service as Svc] ?? e.service;
      const days = Math.max(
        0,
        Math.ceil((e.trialEndsAt!.getTime() - now.getTime()) / DAY),
      );
      await this.tx.runAsSystem(async (tx) => {
        await notifyUsers(
          tx,
          this.mail,
          e.tenantId,
          await workspaceAdmins(tx, e.tenantId),
          {
            kind: "access",
            title: `Your ${name} trial ends in ${days} day${days === 1 ? "" : "s"}`,
            href: "/admin/plan",
            action: "Request access",
            body: `The ${name} trial for ${tenant} ends on ${e.trialEndsAt!.toISOString().slice(0, 10)}. Your data stays available view only after the trial.`,
          },
          this.env.APP_URL,
        );
        await this.audit.record(tx, {
          action: "trial.reminder_sent",
          entity: "entitlement",
          entityId: e.id,
          tenantId: e.tenantId,
          after: { service: e.service },
        });
      });
      reminded++;
    }
    return { reminded };
  }

  /** Closing period (30 days) over → soft-delete the workspace and queue the file/row purge. */
  @Cron("workspaces.close_expired", "30 6 * * *")
  async closeExpired() {
    const now = new Date();
    return this.tx.runAsSystem(async (tx) => {
      const closed = await tx
        .update(tenants)
        .set({ status: "closed", deletedAt: now, updatedAt: now })
        .where(
          and(
            eq(tenants.status, "closing"),
            lt(tenants.closeRequestedAt, new Date(now.getTime() - 30 * DAY)),
          ),
        )
        .returning({ id: tenants.id });
      for (const t of closed) {
        await this.outbox.add(tx, {
          type: "platform.purge_tenant",
          payload: { tenantId: t.id, requestedBy: null },
        });
        await this.audit.record(tx, {
          action: "workspace.closed",
          entity: "tenant",
          entityId: t.id,
          tenantId: t.id,
        });
      }
      return { closed: closed.length };
    });
  }

  /** NA2 digest: one email with unread notices since the last digest (daily, or weekly on Mondays). */
  @Cron("notifications.digest", "0 6 * * *")
  async digest() {
    const now = new Date();
    const kinds = now.getUTCDay() === 1 ? ["daily", "weekly"] : ["daily"];
    const people = await this.db
      .select({
        userId: notificationPreferences.userId,
        digest: notificationPreferences.digest,
        email: users.email,
        name: users.name,
      })
      .from(notificationPreferences)
      .innerJoin(users, eq(users.id, notificationPreferences.userId))
      .where(
        and(
          inArray(notificationPreferences.digest, kinds),
          eq(users.isActive, true),
          isNull(users.deletedAt),
        ),
      );
    let sent = 0;
    for (const u of people) {
      const [last] = await this.tx.runAsSystem((tx) => tx
        .select({ at: auditLogs.createdAt })
        .from(auditLogs)
        .where(
          and(
            eq(auditLogs.action, "digest.sent"),
            eq(auditLogs.resourceId, u.userId),
          ),
        )
        .orderBy(desc(auditLogs.createdAt))
        .limit(1));
      const since =
        last?.at ??
        new Date(now.getTime() - (u.digest === "weekly" ? 7 : 1) * DAY);
      if (now.getTime() - since.getTime() < 20 * 3600e3) continue; // already sent today (re-runs are safe)
      const items = await this.tx.runAsSystem((tx) => tx
        .select({
          title: userNotifications.title,
          body: userNotifications.body,
          ws: tenants.name,
        })
        .from(userNotifications)
        .innerJoin(tenants, eq(tenants.id, userNotifications.tenantId))
        .where(
          and(
            eq(userNotifications.userId, u.userId),
            eq(userNotifications.isRead, false),
            gt(userNotifications.createdAt, since),
          ),
        )
        .orderBy(desc(userNotifications.createdAt))
        .limit(30));
      if (!items.length) continue;
      await this.tx.runAsSystem(async (tx) => {
        const n = items.length;
        await this.mail.queue(tx, {
          to: u.email,
          template: "notification",
          data: {
            title: `Your Komputy ${u.digest} digest · ${n} update${n === 1 ? "" : "s"}`,
            body: `Hi ${u.name.split(" ")[0]}, here's what happened since your last digest. ${items.map((i) => `${i.ws}: ${i.title}: ${i.body}`).join(" · ")}`,
            url: new URL("/notifications", this.env.APP_URL).toString(),
          },
        });
        await this.audit.record(tx, {
          action: "digest.sent",
          entity: "user",
          entityId: u.userId,
          tenantId: null,
          after: { count: n },
        });
      });
      sent++;
    }
    return { sent };
  }

  /** Walks the audit hash chain; a break is logged as an error (alerting picks it up). */
  @Cron("audit.verify", "0 4 * * *")
  async auditVerify() {
    const broken = await this.tx.runAsSystem((tx) => this.audit.verify(tx));
    if (broken !== null)
      this.log.error({ event: "audit.chain_broken", seq: broken });
    return { broken };
  }

  /** Active support sessions past their end → ended; requests nobody answered in 24 h → cancelled. */
  @Cron("support.expire_sessions", "*/5 * * * *")
  async supportExpire() {
    const now = new Date();
    return this.tx.runAsSystem(async (tx) => {
      const ended = await tx
        .update(supportSessions)
        .set({ status: "ended", updatedAt: now })
        .where(
          and(
            eq(supportSessions.status, "active"),
            lt(supportSessions.endsAt, now),
          ),
        )
        .returning({
          id: supportSessions.id,
          tenantId: supportSessions.tenantId,
        });
      const stale = await tx
        .update(supportSessions)
        .set({ status: "cancelled", updatedAt: now })
        .where(
          and(
            eq(supportSessions.status, "requested"),
            lt(supportSessions.createdAt, new Date(now.getTime() - DAY)),
          ),
        )
        .returning({ id: supportSessions.id });
      for (const tenantId of new Set(ended.map((s) => s.tenantId)))
        await bumpAuthz(tx, tenantId);
      for (const s of ended) {
        await notifyUsers(
          tx,
          this.mail,
          s.tenantId,
          await workspaceAdmins(tx, s.tenantId),
          {
            kind: "security",
            title: "Komputy Support session ended",
            body: "Access was removed automatically when the time ran out.",
            href: "/admin/security",
            email: false,
          },
          this.env.APP_URL,
        );
        await this.audit.record(tx, {
          action: "support.expired",
          entity: "support_session",
          entityId: s.id,
          tenantId: s.tenantId,
        });
      }
      return { supportEnded: ended.length, supportCancelled: stale.length };
    });
  }
}
