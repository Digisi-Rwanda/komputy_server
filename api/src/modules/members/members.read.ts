import { and, eq, gt } from "drizzle-orm";
import { invitations, memberServiceRoles, tenantMemberships, twoFactor, users } from "@/db/schema";
import type { Tx } from "@/core/db/db";
import type { EclRole, LeasesRole, WorkspaceRole } from "@/domain/auth/policy";
import { ago, initials } from "../workspaces/shared";

export interface Member { id: string; name: string; initials: string; email: string; title?: string; workspaceRole: WorkspaceRole; ecl: EclRole; leases: LeasesRole; mfa: boolean; status: "active" | "invited" | "disabled"; lastActive: string }

/** CA2: members (with per-service roles) + pending invites as "invited" rows. Row id = membership id or `inv:<id>`. */
export async function listMembers(tx: Tx, tenantId: string): Promise<Member[]> {
  const rows = await tx.select({ m: tenantMemberships, u: users, mfa: twoFactor.verified, svc: memberServiceRoles.service, role: memberServiceRoles.role })
    .from(tenantMemberships)
    .innerJoin(users, eq(users.id, tenantMemberships.userId))
    .leftJoin(twoFactor, eq(twoFactor.userId, tenantMemberships.userId))
    .leftJoin(memberServiceRoles, eq(memberServiceRoles.membershipId, tenantMemberships.id))
    .where(eq(tenantMemberships.tenantId, tenantId));
  const byId = new Map<string, Member>();
  for (const r of rows) {
    const m = byId.get(r.m.id) ?? {
      id: r.m.id, name: r.u.name, initials: initials(r.u.name), email: r.u.email, title: r.u.title ?? undefined,
      workspaceRole: r.m.workspaceRole as WorkspaceRole, ecl: "none" as EclRole, leases: "none" as LeasesRole, mfa: Boolean(r.mfa),
      status: r.m.status === "disabled" || !r.u.isActive ? ("disabled" as const) : ("active" as const), lastActive: ago(r.u.lastLoginAt),
    };
    if (r.svc === "ecl") m.ecl = r.role as EclRole;
    if (r.svc === "leases") m.leases = r.role as LeasesRole;
    byId.set(r.m.id, m);
  }
  const invites = await tx.select().from(invitations).where(and(eq(invitations.tenantId, tenantId), eq(invitations.status, "pending"), gt(invitations.expiresAt, new Date())));
  const order = { owner: 0, admin: 1, member: 2 } as const;
  return [
    ...[...byId.values()].sort((a, b) => order[a.workspaceRole] - order[b.workspaceRole] || a.name.localeCompare(b.name)),
    ...invites.map((i): Member => {
      const roles = (i.serviceRoles ?? {}) as Record<string, string>;
      const days = Math.ceil((i.expiresAt.getTime() - Date.now()) / 864e5);
      return { id: `inv:${i.id}`, name: i.email.split("@")[0], initials: initials(i.email), email: i.email, workspaceRole: i.workspaceRole as WorkspaceRole, ecl: (roles.ecl ?? "none") as EclRole, leases: (roles.leases ?? "none") as LeasesRole, mfa: false, status: "invited", lastActive: days <= 1 ? "Expires tomorrow" : `Expires in ${days} days` };
    }),
  ];
}
