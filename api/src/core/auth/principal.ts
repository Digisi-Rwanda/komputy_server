import type { Principal } from "@/domain/auth/policy";
import type { SessionUser } from "../http/context";

/** Token claims → the policy's Principal (membershipId is not in the token; policy never reads it). */
export const principalOf = (u: SessionUser): Principal => ({
  userId: u.id, email: u.email, name: u.name, sessionId: u.sid, mfa: u.mfa, staff: u.staff,
  tenantId: u.tenantId, membershipId: null, workspaceRole: u.workspaceRole, services: u.services,
});
