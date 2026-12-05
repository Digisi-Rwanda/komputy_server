import { z } from "zod";
import { dto } from "@/core/http/dto";
import { ECL_ROLES, LEASES_ROLES } from "@/domain/auth/policy";

const ecl = z.enum(ECL_ROLES as [string, ...string[]]), leases = z.enum(LEASES_ROLES as [string, ...string[]]);
export class ServiceRoleDto extends dto(
  z.object({ service: z.enum(["ecl", "leases"]), role: z.string().max(16) })
    .refine((v) => (v.service === "ecl" ? ECL_ROLES : LEASES_ROLES).includes(v.role as never), { message: "Unknown role for this service", path: ["role"] }),
) {}
export class WorkspaceRoleDto extends dto(z.object({ role: z.enum(["admin", "member"]) })) {}
export class StatusDto extends dto(z.object({ status: z.enum(["active", "disabled"]) })) {}
export class RemindDto extends dto(z.object({ membershipIds: z.array(z.string().min(10).max(26)).min(1).max(100) })) {}
export class InviteDto extends dto(z.object({ emails: z.array(z.email().max(254)).min(1).max(50), workspaceRole: z.enum(["admin", "member"]), roles: z.object({ ecl, leases }), message: z.string().max(500).optional() })) {}

export const MemberOut = z.object({
  id: z.string(), name: z.string(), initials: z.string(), email: z.string(), title: z.string().optional(), workspaceRole: z.enum(["owner", "admin", "member"]),
  ecl: z.enum(["none", "viewer", "analyst", "reviewer"]), leases: z.enum(["none", "viewer", "preparer", "reviewer", "poster"]), mfa: z.boolean(), status: z.enum(["active", "invited", "disabled"]), lastActive: z.string(),
});
export const MembersOut = z.array(MemberOut);
export const OkOut = z.object({ ok: z.boolean() });
export const SentOut = z.object({ sent: z.number() });
export const InvitedOut = z.object({ sent: z.number(), skipped: z.array(z.object({ email: z.string(), reason: z.enum(["already_member"]) })) });
