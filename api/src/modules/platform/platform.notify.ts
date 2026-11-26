// Small shared helpers for the staff console and system crons (ports of web server/notify + dal/members bits).
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import {
  refreshTokens,
  sessions,
  tenantMemberships,
  tenants,
  userNotifications,
  users,
} from "@/db/schema";
import type { Tx } from "@/core/db/db";
import { newId } from "@/core/db/ids";
import type { MailService } from "@/core/mail/mail.service";

export const NAME = {
  ecl: "Expected Credit Loss",
  leases: "Lease Accounting",
} as const;
export type Svc = keyof typeof NAME;

/** "2 h ago" style labels (web dal/members `ago`). */
export function ago(d: Date | null | undefined): string {
  if (!d) return "Never";
  const m = Math.floor((Date.now() - d.getTime()) / 6e4);
  if (m < 2) return "Now";
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} h ago`;
  const days = Math.floor(h / 24);
  return days === 1 ? "Yesterday" : `${days} days ago`;
}

/** Authz version bump: every member's next refresh re-reads roles/entitlements. */
export const bumpAuthz = (tx: Tx, tenantId: string) =>
  tx
    .update(tenants)
    .set({ authzVersion: sql`${tenants.authzVersion} + 1` })
    .where(eq(tenants.id, tenantId));

/** Signs a person out everywhere (sessions + refresh token families). */
export async function revokeUserSessions(
  tx: Tx,
  userId: string,
  reason: string,
) {
  const now = new Date();
  await tx
    .update(sessions)
    .set({ revokedAt: now, revokeReason: reason })
    .where(and(eq(sessions.userId, userId), isNull(sessions.revokedAt)));
  await tx
    .update(refreshTokens)
    .set({ isRevoked: true, revokedAt: now })
    .where(
      and(eq(refreshTokens.userId, userId), eq(refreshTokens.isRevoked, false)),
    );
}

export async function workspaceAdmins(tx: Tx, tenantId: string) {
  return tx
    .select({ id: users.id, email: users.email, name: users.name })
    .from(tenantMemberships)
    .innerJoin(users, eq(users.id, tenantMemberships.userId))
    .where(
      and(
        eq(tenantMemberships.tenantId, tenantId),
        eq(tenantMemberships.status, "active"),
        inArray(tenantMemberships.workspaceRole, ["owner", "admin"]),
        eq(users.isActive, true),
      ),
    );
}

export type Notice = {
  kind: string;
  title: string;
  body: string;
  href?: string;
  action?: string;
  email?: boolean;
};

/**
 * In-app notice + email to each recipient, in the caller's tx.
 * shortcut: bypasses notification preferences/muted kinds (N1's notify-events owns those), switch to its dispatcher once it lands.
 */
export async function notifyUsers(
  tx: Tx,
  mail: MailService,
  tenantId: string,
  to: { id: string; email: string }[],
  n: Notice,
  appUrl: string,
) {
  for (const u of to) {
    await tx
      .insert(userNotifications)
      .values({
        id: newId(),
        userId: u.id,
        tenantId,
        kind: n.kind,
        title: n.title.slice(0, 255),
        body: n.body,
        href: n.href ?? null,
        action: n.action ?? null,
      });
    if (n.email !== false)
      await mail.queue(tx, {
        to: u.email,
        template: "notification",
        data: {
          title: n.title,
          body: n.body,
          url: n.href ? new URL(n.href, appUrl).toString() : undefined,
        },
      });
  }
}
