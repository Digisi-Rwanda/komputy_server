import { Injectable } from "@nestjs/common";
import { and, desc, eq, inArray, notInArray, sql } from "drizzle-orm";
import { eclRuns, memberServiceRoles, notificationPreferences, tenantMemberships, userNotifications, users } from "@/db/schema";
import type { Tx } from "@/core/db/db";
import { newId } from "@/core/db/ids";
import { TxService } from "@/core/db/tx";
import { MailService } from "@/core/mail/mail.service";
import type { MessageProps } from "@/core/mail/templates";
import { RealtimeService } from "@/core/realtime/realtime.service";
import { channels, type NotifyEvent, type NotifyKind as Kind } from "@/domain/notify-events";
import { refuse } from "../workspaces/shared";
import { modernHref } from "@/domain/notify-events";

export interface Notice { event: NotifyEvent; kind: Kind; tenantId: string; title: string; body: string; href?: string; action?: string; email?: { subject: string; message: MessageProps } }
const KINDS = new Set<Kind>(["runs", "leases", "access", "workspace", "security"]);
/** Locked cells (security, reviewer sign-off email) can't be turned off. */
const LOCKED = new Set(["device:app", "device:email", "pw:app", "pw:email", "support:app", "support:email", "signoff:email"]);
const DEFAULT_ROW = { runCompleted: true, runFailed: true, weeklySummary: false, memberJoined: true, productUpdates: false };

/**
 * One entry point for in-app + email notices (original server/notify.ts), honouring each recipient's matrix, muted
 * kinds and digest. Exported: every module (and the Python `notify.dispatch` events) notifies through here.
 */
@Injectable()
export class NotificationsService {
  constructor(private readonly tx: TxService, private readonly mail: MailService, private readonly rt: RealtimeService) {}

  /** In the caller's tx. Returns the users who got an in-app row (call `pushed()` with it after commit). */
  async notify(tx: Tx, userIds: string[], n: Notice): Promise<string[]> {
    const ids = [...new Set(userIds)];
    if (!ids.length) return [];
    const [prefs, people] = await Promise.all([
      tx.select().from(notificationPreferences).where(inArray(notificationPreferences.userId, ids)),
      n.email ? tx.select({ id: users.id, email: users.email }).from(users).where(inArray(users.id, ids)) : Promise.resolve([]),
    ]);
    const byUser = new Map(prefs.map((p) => [p.userId, p]));
    const rows: (typeof userNotifications.$inferInsert)[] = [];
    for (const id of ids) {
      const c = channels(n.event, n.kind, byUser.get(id));
      if (c.app) rows.push({ id: newId(), userId: id, tenantId: n.tenantId, kind: n.kind, isRead: false, title: n.title.slice(0, 255), body: n.body, href: n.href ?? null, action: n.action ?? null });
      const to = people.find((u) => u.id === id)?.email;
      if (c.email && n.email && to) await this.mail.queue(tx, { to, template: "message", data: { subject: n.email.subject, message: n.email.message } });
    }
    if (rows.length) await tx.insert(userNotifications).values(rows);
    return rows.map((r) => r.userId);
  }

  /** Realtime hint after commit (the bell refetches). */
  async pushed(userIds: string[]) {
    await Promise.all(userIds.map((userId) => this.rt.emit({ userId }, "notifications.new", {}).catch(() => null)));
  }

  /** Active owners/admins of a workspace (most workspace notices go to them). */
  async workspaceAdmins(tx: Tx, tenantId: string) {
    const r = await tx.select({ id: tenantMemberships.userId }).from(tenantMemberships)
      .where(and(eq(tenantMemberships.tenantId, tenantId), inArray(tenantMemberships.workspaceRole, ["owner", "admin"]), eq(tenantMemberships.status, "active")));
    return r.map((x) => x.id);
  }

  /** Engine recipients (original server/engine/events.ts): explicit ids, "*" every active member, "*reviewers" = service reviewers/posters + admins. */
  async recipients(tx: Tx, tenantId: string, to: string[] | "*" | "*reviewers", kind: Kind, exclude: string[] = []) {
    if (Array.isArray(to)) return to.filter((id) => !exclude.includes(id));
    const service = kind === "leases" ? "leases" : "ecl";
    const rows = await tx.select({ id: tenantMemberships.userId, wr: tenantMemberships.workspaceRole, role: memberServiceRoles.role }).from(tenantMemberships)
      .leftJoin(memberServiceRoles, and(eq(memberServiceRoles.membershipId, tenantMemberships.id), eq(memberServiceRoles.service, service)))
      .where(and(eq(tenantMemberships.tenantId, tenantId), eq(tenantMemberships.status, "active"), exclude.length ? notInArray(tenantMemberships.userId, exclude) : undefined));
    return [...new Set(rows.filter((x) => to === "*" || x.wr === "owner" || x.wr === "admin" || x.role === "reviewer" || x.role === "poster").map((x) => x.id))];
  }

  // ---- HTTP (NA1, NA2)
  async list(userId: string, tenantId: string | null) {
    if (!tenantId) return { items: [], muted: [], unread: 0 };
    return this.tx.run(async (tx) => {
      const [rows, [prefs], [{ n }]] = await Promise.all([
        tx.select().from(userNotifications).where(and(eq(userNotifications.userId, userId), eq(userNotifications.tenantId, tenantId))).orderBy(desc(userNotifications.createdAt)).limit(50),
        tx.select({ muted: notificationPreferences.mutedKinds }).from(notificationPreferences).where(eq(notificationPreferences.userId, userId)),
        tx.select({ n: sql<number>`count(*)::int` }).from(userNotifications).where(and(eq(userNotifications.userId, userId), eq(userNotifications.tenantId, tenantId), eq(userNotifications.isRead, false))),
      ]);
      // Stored rows from before the new UI may carry RUN-xxxx refs: resolve them to run ids once per page.
      const refs = [...new Set(rows.map((r) => /^\/ecl\/runs\/(RUN-\d+)/.exec(r.href ?? "")?.[1]).filter((x): x is string => !!x))];
      const ids = new Map(refs.length ? (await tx.select({ ref: eclRuns.ref, id: eclRuns.id }).from(eclRuns).where(and(eq(eclRuns.tenantId, tenantId), inArray(eclRuns.ref, refs)))).map((x) => [x.ref!, x.id] as const) : []);
      return {
        items: rows.map((r) => ({ id: r.id, kind: KINDS.has(r.kind as Kind) ? (r.kind as Kind) : "workspace", title: r.title, meta: r.body, at: r.createdAt.toISOString(), read: r.isRead, action: r.action ?? undefined, href: r.href ? modernHref(r.href, ids) : undefined })),
        muted: (prefs?.muted ?? []) as Kind[], unread: n,
      };
    });
  }

  async unread(userId: string, tenantId: string | null) {
    if (!tenantId) return { unread: 0 };
    const [{ n }] = await this.tx.run((tx) => tx.select({ n: sql<number>`count(*)::int` }).from(userNotifications).where(and(eq(userNotifications.userId, userId), eq(userNotifications.tenantId, tenantId), eq(userNotifications.isRead, false))));
    return { unread: n };
  }

  /** Omit ids = all. */
  async markRead(userId: string, tenantId: string, ids?: string[]) {
    await this.tx.run(async (tx) => {
      const mine = and(eq(userNotifications.userId, userId), eq(userNotifications.tenantId, tenantId), eq(userNotifications.isRead, false));
      await tx.update(userNotifications).set({ isRead: true, readAt: new Date() }).where(ids ? and(mine, inArray(userNotifications.id, ids)) : mine);
    });
    return { ok: true };
  }

  private async prefsRow(tx: Tx, userId: string) {
    const [row] = await tx.select().from(notificationPreferences).where(eq(notificationPreferences.userId, userId));
    return row;
  }

  async setMuted(userId: string, kind: Kind, muted: boolean) {
    return this.tx.run(async (tx) => {
      const row = await this.prefsRow(tx, userId);
      const next = new Set(row?.mutedKinds ?? []);
      if (muted) next.add(kind); else next.delete(kind);
      if (row) await tx.update(notificationPreferences).set({ mutedKinds: [...next], updatedAt: new Date() }).where(eq(notificationPreferences.id, row.id));
      else await tx.insert(notificationPreferences).values({ id: newId(), userId, ...DEFAULT_ROW, mutedKinds: [...next] });
      return { muted: [...next] };
    });
  }

  async getPrefs(userId: string) {
    const row = await this.tx.run((tx) => this.prefsRow(tx, userId));
    return { matrix: (row?.matrix ?? {}) as Record<string, boolean>, digest: (row?.digest ?? "daily") as "off" | "daily" | "weekly", muted: row?.mutedKinds ?? [] };
  }

  async savePrefs(userId: string, input: { cell?: string; on?: boolean; digest?: "off" | "daily" | "weekly" }) {
    if (input.cell && LOCKED.has(input.cell)) throw refuse("This notification is always on.", "notification_locked");
    await this.tx.run(async (tx) => {
      const row = await this.prefsRow(tx, userId);
      const matrix = { ...((row?.matrix ?? {}) as Record<string, boolean>), ...(input.cell && input.on !== undefined ? { [input.cell]: input.on } : {}) };
      const values = { matrix, ...(input.digest && { digest: input.digest }), updatedAt: new Date() };
      if (row) await tx.update(notificationPreferences).set(values).where(eq(notificationPreferences.id, row.id));
      else await tx.insert(notificationPreferences).values({ id: newId(), userId, ...DEFAULT_ROW, ...values });
    });
    return this.getPrefs(userId);
  }
}
