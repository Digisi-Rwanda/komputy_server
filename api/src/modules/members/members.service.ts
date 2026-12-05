import { Injectable } from "@nestjs/common";
import { and, eq, inArray } from "drizzle-orm";
import { invitations, memberServiceRoles, sessions, tenantMemberships, tenants, twoFactor, users } from "@/db/schema";
import { AuditService } from "@/core/db/audit";
import type { Tx } from "@/core/db/db";
import { newId } from "@/core/db/ids";
import { TxService } from "@/core/db/tx";
import type { SessionUser } from "@/core/http/context";
import { MailService } from "@/core/mail/mail.service";
import { canChangeRole } from "@/domain/auth/policy";
import { principalOf } from "@/core/auth/principal";
import { NotificationsService } from "../notifications/notifications.service";
import { bumpAuthz, link, membershipIn, refuse, remainingAdmins } from "../workspaces/shared";
import { listMembers } from "./members.read";
import { revokeUserSessions } from "../platform/platform.notify";

const svcName = (s: string) => (s === "ecl" ? "ECL" : "Leases");
const svcLong = (s: string) => (s === "ecl" ? "Expected Credit Loss" : "Lease Accounting");
const roleText = (r: string) => (r === "none" ? "no access" : r);

/** CA2 members + CA3 invites (original lib/actions/members.ts). */
@Injectable()
export class MembersService {
  constructor(private readonly tx: TxService, private readonly notes: NotificationsService, private readonly mail: MailService, private readonly audit: AuditService) {}

  list(u: SessionUser) { return this.tx.run((tx) => listMembers(tx, u.tenantId!)); }

  private async after<T>(fn: (tx: Tx, pushed: string[]) => Promise<T>) {
    const pushed: string[] = [];
    const r = await this.tx.run((tx) => fn(tx, pushed));
    await this.notes.pushed(pushed);
    return r;
  }

  /** CA2 inline role select ("none" removes access). */
  async setServiceRole(u: SessionUser, membershipId: string, service: "ecl" | "leases", role: string) {
    if (membershipId.startsWith("inv:")) return this.updateInvite(u, membershipId, (i) => ({ serviceRoles: { ...(i.serviceRoles as Record<string, string>), [service]: role } }));
    return this.after(async (tx, pushed) => {
      const m = await membershipIn(tx, u.tenantId!, membershipId);
      const where = and(eq(memberServiceRoles.membershipId, m.id), eq(memberServiceRoles.service, service));
      const [before] = await tx.select({ role: memberServiceRoles.role }).from(memberServiceRoles).where(where);
      await tx.delete(memberServiceRoles).where(where);
      if (role !== "none") await tx.insert(memberServiceRoles).values({ id: newId(), tenantId: u.tenantId!, membershipId: m.id, service, role });
      await bumpAuthz(tx, u.tenantId!);
      if (m.userId !== u.id) pushed.push(...await this.notes.notify(tx, [m.userId], {
        event: "role", kind: "workspace", tenantId: u.tenantId!, title: `Your ${svcName(service)} role is now ${roleText(role)}`, body: `Changed by ${u.name}`, href: "/hub",
        email: { subject: "Your Komputy access changed", message: { preview: "Your role changed", headline: "Your access changed", paragraphs: [`${u.name} changed your ${svcLong(service)} role to ${roleText(role)}.`], cta: { label: "Open Komputy", href: link("/hub") } } },
      }));
      const [who] = await tx.select({ name: users.name }).from(users).where(eq(users.id, m.userId));
      await this.audit.record(tx, { action: "member.service_role_changed", entity: "membership", entityId: m.id, before: { role: before?.role ?? "none" }, after: { userId: m.userId, service: service === "ecl" ? "ECL" : "Leases", role, object: `${who?.name}: ${before?.role ?? "none"} → ${role}` } });
      return { ok: true };
    });
  }

  /** CA2 make administrator / make member. The owner role only changes via ownership transfer. */
  async setWorkspaceRole(u: SessionUser, membershipId: string, role: "admin" | "member") {
    if (membershipId.startsWith("inv:")) return this.updateInvite(u, membershipId, () => ({ workspaceRole: role, role: role === "admin" ? "administrator" : "analyst" }));
    return this.after(async (tx, pushed) => {
      const m = await membershipIn(tx, u.tenantId!, membershipId);
      if (!canChangeRole(principalOf(u), { workspaceRole: m.workspaceRole as "owner" | "admin" | "member", userId: m.userId }, role)) throw refuse("The owner's role can't be changed here.", "owner_role");
      if (role === "member" && (await remainingAdmins(tx, u.tenantId!, m.id)) === 0) throw refuse("At least one administrator is required.", "last_admin");
      await tx.update(tenantMemberships).set({ workspaceRole: role, role: role === "admin" ? "administrator" : "analyst", updatedAt: new Date() }).where(eq(tenantMemberships.id, m.id));
      await bumpAuthz(tx, u.tenantId!);
      pushed.push(...await this.notes.notify(tx, [m.userId], {
        event: "role", kind: "workspace", tenantId: u.tenantId!, title: role === "admin" ? "You're now a workspace administrator" : "You're now a workspace member", body: `Changed by ${u.name}`, href: "/hub",
        email: { subject: "Your Komputy role changed", message: { preview: "Your role changed", headline: role === "admin" ? "You're now an administrator" : "Your role changed", paragraphs: [`${u.name} made you a workspace ${role === "admin" ? "administrator" : "member"}.`], cta: { label: "Open Komputy", href: link("/hub") } } },
      }));
      await this.audit.record(tx, { action: "member.role_changed", entity: "membership", entityId: m.id, before: { role: m.workspaceRole }, after: { userId: m.userId, role } });
      return { ok: true };
    });
  }

  /** CA2 disable / enable without removing history. */
  async setStatus(u: SessionUser, membershipId: string, status: "active" | "disabled") {
    return this.tx.run(async (tx) => {
      const m = await membershipIn(tx, u.tenantId!, membershipId);
      if (m.workspaceRole === "owner") throw refuse("The owner can't be disabled.", "owner_protected");
      if (m.userId === u.id) throw refuse("You can't disable yourself.", "self");
      if (status === "disabled" && m.workspaceRole === "admin" && (await remainingAdmins(tx, u.tenantId!, m.id)) === 0) throw refuse("At least one administrator is required.", "last_admin");
      await tx.update(tenantMemberships).set({ status, updatedAt: new Date() }).where(eq(tenantMemberships.id, m.id));
      // Drop their session's pointer to this workspace so the next refresh re-checks membership.
      if (status === "disabled") await tx.update(sessions).set({ activeOrganizationId: null }).where(and(eq(sessions.userId, m.userId), eq(sessions.activeOrganizationId, u.tenantId!)));
      await bumpAuthz(tx, u.tenantId!);
      await this.audit.record(tx, { action: status === "disabled" ? "member.disabled" : "member.enabled", entity: "membership", entityId: m.id, after: { userId: m.userId } });
      return { ok: true };
    });
  }

  async remove(u: SessionUser, membershipId: string) {
    return this.tx.run(async (tx) => {
      const m = await membershipIn(tx, u.tenantId!, membershipId);
      if (m.workspaceRole === "owner") throw refuse("The owner can't be removed. Transfer ownership first.", "owner_protected");
      if (m.userId === u.id) throw refuse("You can't remove yourself. Ask another administrator.", "self");
      if (m.workspaceRole === "admin" && (await remainingAdmins(tx, u.tenantId!, m.id)) === 0) throw refuse("At least one administrator is required.", "last_admin");
      await tx.delete(tenantMemberships).where(eq(tenantMemberships.id, m.id));
      await tx.update(sessions).set({ activeOrganizationId: null }).where(and(eq(sessions.userId, m.userId), eq(sessions.activeOrganizationId, u.tenantId!)));
      await bumpAuthz(tx, u.tenantId!);
      await this.audit.record(tx, { action: "member.removed", entity: "membership", entityId: m.id, after: { userId: m.userId, role: m.workspaceRole } });
      return { ok: true };
    });
  }

  /** N7: an admin removes another member's authenticator (lost phone); they enrol again at next sign in. Sessions revoked, member emailed, audited. */
  async resetMfa(u: SessionUser, membershipId: string) {
    return this.tx.run(async (tx) => {
      const m = await membershipIn(tx, u.tenantId!, membershipId);
      if (m.userId === u.id) throw refuse("Reset your own authenticator from your account security page.", "self");
      if (m.workspaceRole === "owner" && u.workspaceRole !== "owner") throw refuse("Only the owner can reset the owner's authenticator.", "owner_protected");
      const [usr] = await tx.select({ email: users.email, name: users.name }).from(users).where(eq(users.id, m.userId));
      const removed = await tx.delete(twoFactor).where(eq(twoFactor.userId, m.userId)).returning({ id: twoFactor.id });
      if (!removed.length) throw refuse("This member hasn't set up two factor authentication.", "mfa_not_enabled");
      await revokeUserSessions(tx, m.userId, "mfa_reset");
      await this.mail.queue(tx, { to: usr!.email, template: "auth.security", data: { subject: "Your two-factor authentication was reset", message: `${u.name}, an administrator of your workspace, reset your authenticator. Set it up again the next time you sign in.`, url: link("/account/security") } });
      await this.audit.record(tx, { action: "member.mfa_reset", entity: "membership", entityId: m.id, after: { userId: m.userId } });
      return { ok: true };
    });
  }

  /** CA2 "Require MFA": reminder email; the hard rule is the workspace policy (CA7). */
  async remindMfa(u: SessionUser, membershipIds: string[]) {
    return this.tx.run(async (tx) => {
      const rows = await tx.select({ email: users.email, name: users.name, mfa: twoFactor.verified }).from(tenantMemberships)
        .innerJoin(users, eq(users.id, tenantMemberships.userId)).leftJoin(twoFactor, eq(twoFactor.userId, users.id))
        .where(and(eq(tenantMemberships.tenantId, u.tenantId!), inArray(tenantMemberships.id, membershipIds)));
      const targets = rows.filter((r) => !r.mfa);
      for (const r of targets) await this.mail.queue(tx, { to: r.email, template: "auth.mfa_reminder", data: { name: r.name, url: link("/account/security") } });
      await this.audit.record(tx, { action: "member.mfa_reminder", entity: "workspace", entityId: u.tenantId, after: { count: targets.length } });
      return { sent: targets.length };
    });
  }

  /** CA3 invite: allowed-domain policy, skips current members, 7-day expiry, durable email. */
  async invite(u: SessionUser, b: { emails: string[]; workspaceRole: "admin" | "member"; roles: { ecl: string; leases: string }; message?: string }) {
    return this.tx.run(async (tx) => {
      const [t] = await tx.select({ name: tenants.name, domains: tenants.allowedDomains }).from(tenants).where(eq(tenants.id, u.tenantId!));
      const emails = [...new Set(b.emails.map((e) => e.toLowerCase()))];
      const blocked = t.domains.length ? emails.filter((e) => !t.domains.includes(e.split("@")[1])) : [];
      if (blocked.length) throw refuse(`Only ${t.domains.map((d) => `@${d}`).join(", ")} addresses are allowed (workspace security policy).`, "domain_not_allowed");
      const members = await tx.select({ email: users.email }).from(tenantMemberships).innerJoin(users, eq(users.id, tenantMemberships.userId)).where(and(eq(tenantMemberships.tenantId, u.tenantId!), inArray(users.email, emails)));
      const fresh = emails.filter((e) => !members.some((m) => m.email === e));
      if (!fresh.length) throw refuse("Everyone on the list is already a member.", "already_members");
      // Re-inviting replaces the previous pending invite for that address.
      await tx.update(invitations).set({ status: "canceled", updatedAt: new Date() }).where(and(eq(invitations.tenantId, u.tenantId!), eq(invitations.status, "pending"), inArray(invitations.email, fresh)));
      for (const email of fresh) {
        const id = newId();
        await tx.insert(invitations).values({ id, tenantId: u.tenantId!, email, invitedByUserId: u.id, role: b.workspaceRole === "admin" ? "administrator" : "analyst", workspaceRole: b.workspaceRole, serviceRoles: b.roles, message: b.message ?? null, status: "pending", expiresAt: new Date(Date.now() + 7 * 864e5) });
        await this.mail.queue(tx, { to: email, template: "auth.invite", data: { inviter: u.name, workspace: t.name, message: b.message, url: link(`/invite/${id}`) } });
      }
      await this.audit.record(tx, { action: "member.invited", entity: "workspace", entityId: u.tenantId, after: { emails: fresh.join(", "), workspaceRole: b.workspaceRole, roles: b.roles } });
      return { sent: fresh.length, skipped: emails.filter((e) => !fresh.includes(e)).map((email) => ({ email, reason: "already_member" as const })) };
    });
  }

  /** Per-invitee roles: the members table edits invited rows (`inv:<id>`) in place before they accept. */
  private async updateInvite(u: SessionUser, id: string, patch: (i: typeof invitations.$inferSelect) => Partial<typeof invitations.$inferInsert>) {
    return this.tx.run(async (tx) => {
      const i = await this.pending(tx, u.tenantId!, id);
      const p = patch(i);
      await tx.update(invitations).set({ ...p, updatedAt: new Date() }).where(eq(invitations.id, i.id));
      await this.audit.record(tx, { action: "member.invite_updated", entity: "invitation", entityId: i.id, before: { workspaceRole: i.workspaceRole, roles: i.serviceRoles }, after: { email: i.email, ...p } });
      return { ok: true };
    });
  }

  private async pending(tx: Tx, tenantId: string, id: string) {
    id = id.replace(/^inv:/, ""); // list rows carry `inv:<invitationId>`
    const [i] = await tx.select().from(invitations).where(and(eq(invitations.id, id), eq(invitations.tenantId, tenantId), eq(invitations.status, "pending")));
    if (!i) throw refuse("This invite is no longer pending.", "invite_not_pending");
    return i;
  }

  async resendInvite(u: SessionUser, id: string) {
    return this.tx.run(async (tx) => {
      const i = await this.pending(tx, u.tenantId!, id);
      const [t] = await tx.select({ name: tenants.name }).from(tenants).where(eq(tenants.id, u.tenantId!));
      await tx.update(invitations).set({ expiresAt: new Date(Date.now() + 7 * 864e5), updatedAt: new Date() }).where(eq(invitations.id, i.id));
      await this.mail.queue(tx, { to: i.email, template: "auth.invite_reminder", data: { inviter: u.name, workspace: t.name, url: link(`/invite/${i.id}`) } });
      await this.audit.record(tx, { action: "member.invite_resent", entity: "invitation", entityId: i.id, after: { email: i.email } });
      return { ok: true };
    });
  }

  async revokeInvite(u: SessionUser, id: string) {
    return this.tx.run(async (tx) => {
      const i = await this.pending(tx, u.tenantId!, id);
      await tx.update(invitations).set({ status: "canceled", updatedAt: new Date() }).where(eq(invitations.id, i.id));
      await this.audit.record(tx, { action: "member.invite_revoked", entity: "invitation", entityId: i.id, after: { email: i.email } });
      return { ok: true };
    });
  }
}
