import { OutboxService } from "@/core/db/outbox";
import { Injectable } from "@nestjs/common";
import type { FastifyReply } from "fastify";
import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import {
  accessRequests,
  sessions,
  supportSessions,
  tenantMemberships,
  tenants,
  twoFactor,
  users,
} from "@/db/schema";
import { AuditService } from "@/core/db/audit";
import type { Tx } from "@/core/db/db";
import { TxService } from "@/core/db/tx";
import type { SessionUser } from "@/core/http/context";
import { notFound } from "@/core/http/errors";
import { MailService } from "@/core/mail/mail.service";
import { AuthService } from "../auth/auth.service";
import { entitlementsFor } from "../entitlements/entitlements.read";
import type { ProfileDto, SecurityDto } from "./workspaces.dto";
import {
  ago,
  bumpAuthz,
  codesInText,
  link,
  provisionWorkspace,
  refuse,
  remainingAdmins,
  safeNext,
  validImage,
} from "./shared";

const ROLE_LABEL: Record<string, string> = {
  owner: "Owner",
  admin: "Administrator",
  member: "Member",
};
const fmt = (d: Date) =>
  d.toLocaleString("en-GB", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "Africa/Kigali",
  });

export const toWorkspace = (
  t: typeof tenants.$inferSelect,
  ents: Awaited<ReturnType<typeof entitlementsFor>> extends Map<string, infer E>
    ? E
    : never,
) => ({
  id: t.id,
  name: t.name,
  legalName: t.legalName ?? t.name,
  initial: t.name.trim()[0]?.toUpperCase() ?? "W",
  logo: t.logo ?? undefined,
  country: t.country ?? "",
  currency: t.currency,
  entitlements: ents,
});

/** A3 picker, SH3 switcher, CA6 profile, CA7 security, CA9 danger zone, NA5 my workspaces. */
@Injectable()
export class WorkspacesService {
  constructor(
    private readonly tx: TxService,
    private readonly auth: AuthService,
    private readonly audit: AuditService,
    private readonly mail: MailService,
    private readonly outbox: OutboxService,
  ) {}

  /** Workspaces the user belongs to, most recent first. */
  async mine(userId: string) {
    return this.tx.run(
      async (tx) => {
        const rows = await tx
          .select({ t: tenants, role: tenantMemberships.workspaceRole })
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
          .orderBy(desc(tenantMemberships.joinedAt));
        const ents = await entitlementsFor(
          tx,
          rows.map((r) => r.t.id),
        );
        return rows.map((r) => ({
          workspace: toWorkspace(r.t, ents.get(r.t.id) ?? []),
          role: ROLE_LABEL[r.role] ?? r.role,
          workspaceRole: r.role,
          suspended: r.t.status === "suspended",
          closing: r.t.status === "closing",
        }));
      },
      { tenantId: null },
    );
  }

  /** SH3 / A3: switch the active workspace on this session (no re-login). */
  async select(
    reply: FastifyReply,
    u: SessionUser,
    workspaceId: string,
    next?: string,
  ) {
    await this.tx.run(
      async (tx) => {
        const [m] = await tx
          .select({ status: tenants.status })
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
              eq(tenantMemberships.userId, u.id),
              eq(tenantMemberships.tenantId, workspaceId),
              eq(tenantMemberships.status, "active"),
            ),
          );
        if (!m)
          throw refuse(
            "You're not a member of that workspace.",
            "not_a_member",
          );
        if (m.status === "suspended" && !u.staff)
          throw refuse(
            "This workspace is suspended. Contact your account manager.",
            "suspended",
          );
        await tx
          .update(sessions)
          .set({ impersonatedBy: null })
          .where(eq(sessions.id, u.sid));
      },
      { tenantId: null },
    );
    await this.auth.reissue(reply, u, workspaceId);
    return { next: safeNext(next) };
  }

  /** A3 "Create a new workspace": 14-day trial of one service, then switch to it. */
  async create(
    reply: FastifyReply,
    u: SessionUser,
    b: { company: string; country: string; service: "ecl" | "leases" },
  ) {
    const name = b.company.trim(),
      country = b.country.trim();
    if (name.length < 2 || name.length > 80)
      throw refuse("Enter your company name.", "validation");
    if (!country) throw refuse("Choose your country.", "validation");
    const ws = await this.tx.run(
      async (tx) => {
        const r = await provisionWorkspace(tx, {
          userId: u.id,
          name,
          country,
          services: [b.service],
          emailDomain: u.email.split("@")[1],
        });
        await this.audit.record(tx, {
          action: "workspace.created",
          entity: "workspace",
          entityId: r.tenantId,
          tenantId: r.tenantId,
          after: { via: "picker", service: b.service },
        });
        return r;
      },
      { tenantId: null },
    );
    await this.auth.reissue(reply, u, ws.tenantId);
    return { id: ws.tenantId, next: "/hub?welcome=1" };
  }

  async current(u: SessionUser) {
    return this.tx.run(async (tx) => {
      const [t] = await tx
        .select()
        .from(tenants)
        .where(and(eq(tenants.id, u.tenantId!), isNull(tenants.deletedAt)));
      if (!t) throw notFound("Workspace");
      const [owner] = await tx
        .select({ name: users.name, joined: tenantMemberships.joinedAt })
        .from(tenantMemberships)
        .innerJoin(users, eq(users.id, tenantMemberships.userId))
        .where(
          and(
            eq(tenantMemberships.tenantId, t.id),
            eq(tenantMemberships.workspaceRole, "owner"),
          ),
        )
        .limit(1);
      const [am] = t.accountManagerId
        ? await tx
            .select({ name: users.name, email: users.email })
            .from(users)
            .where(eq(users.id, t.accountManagerId))
        : [];
      const ents = (await entitlementsFor(tx, [t.id])).get(t.id) ?? [];
      return {
        ...toWorkspace(t, ents),
        status: t.status,
        slug: t.slug,
        fiscalYearEnd: t.fiscalYearEnd,
        cadence: t.reportingCadence,
        region: t.region ?? "",
        timezone: t.timezone,
        createdAt: t.createdAt.toISOString(),
        owner: owner?.name ?? null,
        closeRequestedAt: t.closeRequestedAt?.toISOString() ?? null,
        purgeOn: t.closeRequestedAt
          ? new Date(t.closeRequestedAt.getTime() + 30 * 864e5)
              .toISOString()
              .slice(0, 10)
          : null,
        accountManager: am ? { name: am.name, email: am.email } : null,
      };
    });
  }

  /** CA6 profile. Currency affects new runs only (runs keep their own currency). */
  async updateProfile(u: SessionUser, b: ProfileDto) {
    await this.tx.run(async (tx) => {
      const [before] = await tx
        .select()
        .from(tenants)
        .where(eq(tenants.id, u.tenantId!));
      await tx
        .update(tenants)
        .set({
          name: b.name,
          legalName: b.legalName || b.name,
          country: b.country,
          currency: b.currency,
          fiscalYearEnd: b.fiscalYearEnd,
          reportingCadence: b.cadence,
          updatedAt: new Date(),
        })
        .where(eq(tenants.id, u.tenantId!));
      await this.audit.record(tx, {
        action: "workspace.profile_updated",
        entity: "workspace",
        entityId: u.tenantId,
        before: {
          name: before.name,
          legalName: before.legalName,
          country: before.country,
          currency: before.currency,
        },
        after: b,
      });
    });
    return this.current(u);
  }

  /** CA6 logo (null removes it). */
  async setLogo(u: SessionUser, logo: string | null) {
    const img = logo === null ? null : validImage(logo);
    if (logo !== null && !img)
      throw refuse(
        "Use a PNG, JPEG or WebP image under 200 KB.",
        "invalid_image",
      );
    await this.tx.run(async (tx) => {
      await tx
        .update(tenants)
        .set({ logo: img, updatedAt: new Date() })
        .where(eq(tenants.id, u.tenantId!));
      await this.audit.record(tx, {
        action: img ? "workspace.logo_updated" : "workspace.logo_removed",
        entity: "workspace",
        entityId: u.tenantId,
      });
    });
    return { logo: img };
  }

  /** CA7: policy + support access requests and session history. */
  async security(u: SessionUser) {
    return this.tx.run(async (tx) => {
      const tenantId = u.tenantId!;
      const [t] = await tx
        .select()
        .from(tenants)
        .where(eq(tenants.id, tenantId));
      const members = await tx
        .select({ mfa: twoFactor.verified })
        .from(tenantMemberships)
        .leftJoin(twoFactor, eq(twoFactor.userId, tenantMemberships.userId))
        .where(
          and(
            eq(tenantMemberships.tenantId, tenantId),
            eq(tenantMemberships.status, "active"),
          ),
        );
      const ss = await tx
        .select({ s: supportSessions, staff: users.name })
        .from(supportSessions)
        .innerJoin(users, eq(users.id, supportSessions.staffId))
        .where(
          and(
            eq(supportSessions.tenantId, tenantId),
            inArray(supportSessions.status, [
              "requested",
              "active",
              "ended",
              "denied",
            ]),
          ),
        )
        .orderBy(desc(supportSessions.createdAt))
        .limit(20);
      const enders = await this.names(
        tx,
        ss.map((x) => x.s.endedBy).filter((x): x is string => Boolean(x)),
      );
      const now = new Date();
      const pending = ss.find((x) => x.s.status === "requested");
      return {
        policy: {
          requireMfa: t.requireMfa,
          timeoutHours: t.sessionTimeoutHours,
          idleSignout: t.idleSignout,
          domains: t.allowedDomains,
          supportPolicy: t.supportPolicy as "ask" | "auto" | "never",
          withoutMfa: members.filter((m) => !m.mfa).length,
        },
        pending: pending
          ? {
              id: pending.s.id,
              who: `${pending.staff} (Komputy Support)`,
              reason: codesInText(pending.s.reason),
              minutes: pending.s.minutes,
              age: ago(pending.s.createdAt),
            }
          : null,
        sessions: ss
          .filter((x) => x.s.status !== "requested")
          .map(({ s, staff }) => {
            const live =
              s.status === "active" && Boolean(s.endsAt && s.endsAt > now);
            const endedBy = s.endedBy ? enders.get(s.endedBy) : undefined;
            return {
              id: s.id,
              who: staff,
              time: s.startsAt
                ? `${fmt(s.startsAt)} to ${s.endsAt ? fmt(s.endsAt).split(", ").pop() : ""}`
                : fmt(s.createdAt),
              status: live
                ? "Active"
                : s.status === "denied"
                  ? "Denied"
                  : endedBy
                    ? `Ended by ${endedBy}`
                    : "Ended",
              actions: s.actionsLogged,
              live,
              until: live ? fmt(s.endsAt!).split(", ").pop()! : null,
            };
          }),
      };
    });
  }

  private async names(tx: Tx, ids: string[]) {
    if (!ids.length) return new Map<string, string>();
    const rows = await tx
      .select({ id: users.id, name: users.name })
      .from(users)
      .where(inArray(users.id, ids));
    return new Map(rows.map((r) => [r.id, r.name]));
  }

  /** CA7 policy. Partial update; audited with before/after. "never" ends running support sessions. */
  async updateSecurity(u: SessionUser, b: SecurityDto) {
    await this.tx.run(async (tx) => {
      const [before] = await tx
        .select()
        .from(tenants)
        .where(eq(tenants.id, u.tenantId!));
      await tx
        .update(tenants)
        .set({
          ...(b.requireMfa !== undefined && { requireMfa: b.requireMfa }),
          ...(b.timeoutHours && { sessionTimeoutHours: b.timeoutHours }),
          ...(b.idleSignout !== undefined && { idleSignout: b.idleSignout }),
          ...(b.domains && { allowedDomains: [...new Set(b.domains)] }),
          ...(b.supportPolicy && { supportPolicy: b.supportPolicy }),
          updatedAt: new Date(),
        })
        .where(eq(tenants.id, u.tenantId!));
      if (b.supportPolicy === "never")
        await tx
          .update(supportSessions)
          .set({ status: "ended", endedBy: u.id, updatedAt: new Date() })
          .where(
            and(
              eq(supportSessions.tenantId, u.tenantId!),
              eq(supportSessions.status, "active"),
            ),
          );
      if (b.requireMfa !== undefined) await bumpAuthz(tx, u.tenantId!);
      await this.audit.record(tx, {
        action: "security.policy_changed",
        entity: "workspace",
        entityId: u.tenantId,
        before: {
          requireMfa: before.requireMfa,
          timeoutHours: before.sessionTimeoutHours,
          idleSignout: before.idleSignout,
          domains: before.allowedDomains,
          supportPolicy: before.supportPolicy,
        },
        after: b,
      });
    });
    return this.security(u);
  }

  /** CA9: to an active administrator (step-up checked by the route). */
  async transferOwnership(
    reply: FastifyReply,
    u: SessionUser,
    membershipId: string,
  ) {
    await this.tx.run(async (tx) => {
      const [me] = await tx
        .select()
        .from(tenantMemberships)
        .where(
          and(
            eq(tenantMemberships.tenantId, u.tenantId!),
            eq(tenantMemberships.userId, u.id),
          ),
        );
      const [to] = await tx
        .select()
        .from(tenantMemberships)
        .where(
          and(
            eq(tenantMemberships.id, membershipId),
            eq(tenantMemberships.tenantId, u.tenantId!),
            eq(tenantMemberships.status, "active"),
          ),
        );
      if (!to || to.workspaceRole !== "admin")
        throw refuse("Choose an active administrator.", "invalid_target");
      await tx
        .update(tenantMemberships)
        .set({ workspaceRole: "owner", updatedAt: new Date() })
        .where(eq(tenantMemberships.id, to.id));
      await tx
        .update(tenantMemberships)
        .set({ workspaceRole: "admin", updatedAt: new Date() })
        .where(eq(tenantMemberships.id, me.id));
      await bumpAuthz(tx, u.tenantId!);
      const [[nu], [t]] = await Promise.all([
        tx
          .select({ email: users.email })
          .from(users)
          .where(eq(users.id, to.userId)),
        tx
          .select({ name: tenants.name })
          .from(tenants)
          .where(eq(tenants.id, u.tenantId!)),
      ]);
      await this.mail.queue(tx, {
        to: nu.email,
        template: "workspace.ownership_received",
        data: { workspace: t.name, from: u.name, url: link("/admin/overview") },
      });
      await this.audit.record(tx, {
        action: "workspace.ownership_transferred",
        entity: "workspace",
        entityId: u.tenantId,
        after: { to: to.userId },
      });
    });
    await this.auth.reissue(reply, u);
    return { ok: true };
  }

  /** N8: queue a zip of the workspace's data; the link goes to the requester's email (bulk queue, workspaces.export). */
  requestExport(u: SessionUser) {
    return this.tx.run(async (tx) => {
      const [me] = await tx.select({ email: users.email }).from(users).where(eq(users.id, u.id));
      await this.outbox.add(tx, { type: "workspaces.export", queue: "bulk", payload: { tenantId: u.tenantId, requestedBy: u.id } });
      await this.audit.record(tx, { action: "workspace.export_requested", entity: "workspace", entityId: u.tenantId });
      return { queued: true as const, email: me.email };
    });
  }

  /** CA9: start the 30-day closing period (purged afterwards by the daily cron), or cancel it. */
  async setClosing(
    u: SessionUser,
    b: { close: boolean; confirmName?: string },
  ) {
    return this.tx.run(async (tx) => {
      const [t] = await tx
        .select()
        .from(tenants)
        .where(eq(tenants.id, u.tenantId!));
      if (b.close) {
        if (b.confirmName !== t.name)
          throw refuse(
            "Type the workspace name exactly to confirm.",
            "confirm_name",
          );
        await tx
          .update(tenants)
          .set({
            status: "closing",
            closeRequestedAt: new Date(),
            closeRequestedBy: u.id,
            updatedAt: new Date(),
          })
          .where(eq(tenants.id, t.id));
      } else {
        if (t.status !== "closing")
          throw refuse("This workspace isn't closing.", "not_closing");
        await tx
          .update(tenants)
          .set({
            status: t.plan === "trial" ? "trial" : "active",
            closeRequestedAt: null,
            closeRequestedBy: null,
            updatedAt: new Date(),
          })
          .where(eq(tenants.id, t.id));
      }
      await bumpAuthz(tx, u.tenantId!);
      await this.audit.record(tx, {
        action: b.close
          ? "workspace.closing_started"
          : "workspace.closing_cancelled",
        entity: "workspace",
        entityId: t.id,
      });
      return {
        purgeOn: new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10),
      };
    });
  }

  /** NA5.2: owners transfer first; the last administrator can't leave. */
  async leave(reply: FastifyReply, u: SessionUser, tenantId: string) {
    await this.tx.run(
      async (tx) => {
        const [m] = await tx
          .select()
          .from(tenantMemberships)
          .where(
            and(
              eq(tenantMemberships.tenantId, tenantId),
              eq(tenantMemberships.userId, u.id),
            ),
          );
        if (!m)
          throw refuse(
            "You're not a member of that workspace.",
            "not_a_member",
          );
        if (m.workspaceRole === "owner")
          throw refuse(
            "Owners can't leave. Transfer ownership first (Admin → Danger zone).",
            "owner_cannot_leave",
          );
        if (
          m.workspaceRole === "admin" &&
          (await remainingAdmins(tx, tenantId, m.id)) === 0
        )
          throw refuse(
            "You're the last administrator. Make someone else an administrator first.",
            "last_admin",
          );
        await tx
          .delete(tenantMemberships)
          .where(eq(tenantMemberships.id, m.id));
        await tx
          .update(sessions)
          .set({ activeOrganizationId: null })
          .where(
            and(
              eq(sessions.userId, u.id),
              eq(sessions.activeOrganizationId, tenantId),
            ),
          );
        await bumpAuthz(tx, tenantId);
        await this.audit.record(tx, {
          action: "member.left",
          entity: "membership",
          entityId: m.id,
          tenantId,
          after: { role: m.workspaceRole },
        });
      },
      { tenantId },
    );
    if (u.tenantId === tenantId) await this.auth.reissue(reply, u, null);
    return { ok: true };
  }

  /** HM1 workspace-side "Needs your attention" (ECL/leases items come from their own modules). */
  async attention(u: SessionUser) {
    return this.tx.run(async (tx) => {
      const items: {
        id: string;
        service: "ecl" | "leases" | "workspace";
        title: string;
        meta: string;
        status: [string, string];
        age: string;
        href: string;
        action: string;
      }[] = [];
      const admin = u.workspaceRole === "owner" || u.workspaceRole === "admin";
      if (admin) {
        const [reqs, support] = await Promise.all([
          tx
            .select()
            .from(accessRequests)
            .where(
              and(
                eq(accessRequests.tenantId, u.tenantId!),
                eq(accessRequests.scope, "member"),
                eq(accessRequests.status, "open"),
              ),
            )
            .limit(3),
          tx
            .select()
            .from(supportSessions)
            .where(
              and(
                eq(supportSessions.tenantId, u.tenantId!),
                eq(supportSessions.status, "requested"),
              ),
            )
            .limit(1),
        ]);
        for (const s of support)
          items.push({
            id: s.id,
            service: "workspace",
            title: "Komputy support requests access",
            meta: codesInText(s.reason),
            status: ["warning", "Waiting"],
            age: ago(s.createdAt).replace(" ago", ""),
            href: "/admin/security",
            action: "Review",
          });
        for (const r of reqs) {
          const d = r.details as Record<string, string>;
          items.push({
            id: r.id,
            service: "workspace",
            title: String(d.title ?? "Access request"),
            meta: String(d.requested ?? ""),
            status: ["info", "Request"],
            age: ago(r.createdAt).replace(" ago", ""),
            href: "/admin/requests",
            action: "Review",
          });
        }
      }
      const ents =
        (await entitlementsFor(tx, [u.tenantId!])).get(u.tenantId!) ?? [];
      for (const e of ents) {
        const days = e.trialEndsAt
          ? Math.ceil((Date.parse(e.trialEndsAt) - Date.now()) / 864e5)
          : null;
        if (e.state === "trial" && days !== null && days <= 7)
          items.push({
            id: `trial-${e.service}`,
            service: e.service === "ecl" ? "ecl" : "leases",
            title: `${e.service === "ecl" ? "Expected Credit Loss" : "Lease Accounting"} trial ends in ${Math.max(0, days)} day${days === 1 ? "" : "s"}`,
            meta: admin
              ? "Request full access to keep working"
              : "Ask your administrator about full access",
            status: ["warning", "Trial"],
            age: "",
            href: admin ? "/admin/plan" : `/locked/${e.service}`,
            action: admin ? "Request access" : "Details",
          });
      }
      if (!u.mfa)
        items.push({
          id: "mfa",
          service: "workspace",
          title: "Turn on two factor authentication",
          meta: "Protect your account with an authenticator app",
          status: ["neutral", "Security"],
          age: "",
          href: "/account/security",
          action: "Set up",
        });
      return items;
    });
  }
}
