import { z } from "zod";
import { dto } from "@/core/http/dto";

const svcRole = z.object({ ecl: z.string(), leases: z.string() });
export const SignInSchema = z.object({ email: z.string().max(254), password: z.string().max(128), keep: z.boolean().optional(), next: z.string().max(500).optional() });
export class SignInDto extends dto(SignInSchema) {}
export class MfaDto extends dto(z.object({ challenge: z.string().min(10).max(200), code: z.string().max(32), mode: z.enum(["totp", "backup"]).default("totp"), trust: z.boolean().optional() })) {}
export const SignUpSchema = z.object({
  name: z.string().max(80), email: z.string().max(254), password: z.string().max(128), company: z.string().max(80), country: z.string().max(64),
  currency: z.string().max(8).optional(), fye: z.string().max(5).optional(), size: z.string().max(40).optional(),
  services: z.array(z.string().max(16)).max(4), terms: z.boolean(),
});
export class SignUpDto extends dto(SignUpSchema) {}
export class EmailDto extends dto(z.object({ email: z.string().max(254) })) {}
export class TokenDto extends dto(z.object({ token: z.string().min(10).max(200) })) {}
export const ResetSchema = z.object({ token: z.string().max(200), password: z.string().max(128), confirm: z.string().max(128) });
export class ResetDto extends dto(ResetSchema) {}
export class SignOutDto extends dto(z.object({ reason: z.enum(["idle"]).optional() })) {}
export class StepUpDto extends dto(z.object({ password: z.string().max(128).optional(), code: z.string().max(16).optional() }).refine((v) => v.password || v.code, "Enter your password or a code")) {}
export const AcceptSchema = z.object({ mode: z.enum(["new", "existing"]), name: z.string().max(80).optional(), password: z.string().max(128).optional(), terms: z.boolean().optional() });
export class AcceptInviteDto extends dto(AcceptSchema) {}

export const NextOut = z.object({ next: z.string() });
export const SignInOut = z.object({ next: z.string(), mfaRequired: z.boolean(), challenge: z.string().optional() });
export const MessageOut = z.object({ message: z.string() });
export const OkOut = z.object({ ok: z.boolean() });
export const StepUpOut = z.object({ token: z.string(), expiresIn: z.number() });
export const InviteOut = z.object({ id: z.string(), email: z.string(), tenant: z.string(), inviter: z.string(), inviterEmail: z.string(), inviterInitials: z.string(), workspaceRole: z.enum(["owner", "admin", "member"]), serviceRoles: svcRole, usable: z.boolean(), existingAccount: z.boolean() }).nullable();
const Ent = z.object({ service: z.string(), state: z.string(), trialEndsAt: z.string().optional(), quota: z.object({ used: z.number(), limit: z.number(), unit: z.string() }).optional() });
export const WorkspaceOut = z.object({ id: z.string(), name: z.string(), legalName: z.string(), initial: z.string(), logo: z.string().optional(), country: z.string(), currency: z.string(), entitlements: z.array(Ent), status: z.string().optional() });
export const SessionOut = z.object({
  user: z.object({ id: z.string(), name: z.string(), email: z.string(), initials: z.string(), title: z.string().optional(), image: z.string().nullable(), emailVerified: z.boolean(), mfa: z.boolean(), staff: z.enum(["admin", "sales", "support"]).nullable() }),
  workspace: WorkspaceOut.nullable(), workspaceRole: z.enum(["owner", "admin", "member"]).nullable(), services: svcRole,
  mfaPending: z.boolean(), suspended: z.boolean(), idleSignout: z.boolean(), supportSession: z.object({ by: z.string(), until: z.string(), approvedBy: z.string() }).nullable(),
  /** Read-only workspace policy every member may see (G13); null without a workspace. */
  policy: z.object({ requireMfa: z.boolean() }).nullable(),
});
export const JwksOut = z.object({ keys: z.array(z.record(z.string(), z.unknown())) });
export const SupportOut = z.object({ next: z.string(), endsAt: z.string() });
