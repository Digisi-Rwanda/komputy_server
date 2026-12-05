import { z } from "zod";
import { dto } from "@/core/http/dto";
import { WorkspaceOut } from "../auth/auth.dto";

export const ProfileSchema = z.object({
  name: z.string().trim().min(2, "Workspace name is required").max(80), legalName: z.string().trim().max(120), country: z.string().max(64),
  currency: z.enum(["RWF", "USD", "KES", "UGX", "TZS", "EUR"]), fiscalYearEnd: z.enum(["12-31", "06-30", "03-31"]), cadence: z.enum(["monthly", "quarterly"]),
});
export class ProfileDto extends dto(ProfileSchema) {}
const DOMAIN = z.string().toLowerCase().regex(/^[a-z0-9-]+(\.[a-z0-9-]+)+$/, "Enter a domain like example.com");
export const SecuritySchema = z.object({
  requireMfa: z.boolean().optional(), timeoutHours: z.union([z.literal(1), z.literal(8), z.literal(24)]).optional(), idleSignout: z.boolean().optional(),
  domains: z.array(DOMAIN).min(1, "Keep at least one allowed domain").max(20).optional(), supportPolicy: z.enum(["ask", "auto", "never"]).optional(),
});
export class SecurityDto extends dto(SecuritySchema) {}
export class SelectDto extends dto(z.object({ workspaceId: z.string().max(26), next: z.string().max(500).optional() })) {}
export class CreateDto extends dto(z.object({ company: z.string().max(80), country: z.string().max(64), service: z.enum(["ecl", "leases"], { message: "Pick a service to try." }) })) {}
export class LogoDto extends dto(z.object({ logo: z.string().max(280_000).nullable() })) {}
export class TransferDto extends dto(z.object({ membershipId: z.string().max(26) })) {}
export class CloseDto extends dto(z.object({ close: z.boolean(), confirmName: z.string().max(120).optional() })) {}

export const MineOut = z.array(z.object({ workspace: WorkspaceOut, role: z.string(), workspaceRole: z.enum(["owner", "admin", "member"]), suspended: z.boolean(), closing: z.boolean() }));
export const NextOut = z.object({ next: z.string() });
export const CreatedOut = z.object({ id: z.string(), next: z.string() });
export const CurrentOut = WorkspaceOut.extend({
  status: z.string(), slug: z.string(), fiscalYearEnd: z.string(), cadence: z.string(), region: z.string(), timezone: z.string(), createdAt: z.string(), owner: z.string().nullable(),
  closeRequestedAt: z.string().nullable(), purgeOn: z.string().nullable(), accountManager: z.object({ name: z.string(), email: z.string() }).nullable(),
});
export const LogoOut = z.object({ logo: z.string().nullable() });
export const SecurityOut = z.object({
  policy: z.object({ requireMfa: z.boolean(), timeoutHours: z.number(), idleSignout: z.boolean(), domains: z.array(z.string()), supportPolicy: z.enum(["ask", "auto", "never"]), withoutMfa: z.number() }),
  pending: z.object({ id: z.string(), who: z.string(), reason: z.string(), minutes: z.number(), age: z.string() }).nullable(),
  sessions: z.array(z.object({ id: z.string(), who: z.string(), time: z.string(), status: z.string(), actions: z.number(), live: z.boolean(), until: z.string().nullable() })),
});
export const OkOut = z.object({ ok: z.boolean() });
export const ClosingOut = z.object({ purgeOn: z.string() });
export const AttentionOut = z.array(z.object({ id: z.string(), service: z.enum(["ecl", "leases", "workspace"]), title: z.string(), meta: z.string(), status: z.tuple([z.string(), z.string()]), age: z.string(), href: z.string(), action: z.string() }));
export const ExportQueuedOut = z.object({ queued: z.literal(true), email: z.string() });
