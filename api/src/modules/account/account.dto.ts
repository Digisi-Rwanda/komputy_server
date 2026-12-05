import { z } from "zod";
import { dto } from "@/core/http/dto";

export const ProfileSchema = z.object({
  name: z.string().trim().min(2, "Enter your full name").max(80), title: z.string().trim().max(80),
  phone: z.string().trim().regex(/^(\+?[0-9 ()-]{7,20})?$/, "Use digits, spaces and an optional +"),
  locale: z.enum(["en", "fr"]), timeZone: z.string().max(64), numberFormat: z.string().max(16),
});
export class ProfileDto extends dto(ProfileSchema) {}
export class PhotoDto extends dto(z.object({ photo: z.string().max(280_000).nullable() })) {}
export class AppearanceDto extends dto(z.object({ density: z.enum(["comfortable", "compact"]).optional(), motion: z.enum(["", "reduce"]).optional(), negatives: z.enum(["parens", "minus"]).optional() })) {}
export class EmailChangeDto extends dto(z.object({ email: z.string().max(254) })) {}
export class PasswordChangeDto extends dto(z.object({ current: z.string().max(128), next: z.string().max(128) })) {}
export class PasswordDto extends dto(z.object({ password: z.string().max(128) })) {}
export class CodeDto extends dto(z.object({ code: z.string().max(16) })) {}

export const AccountOut = z.object({
  name: z.string(), title: z.string(), email: z.string(), emailVerified: z.boolean(), phone: z.string(), locale: z.string(), timeZone: z.string(), numberFormat: z.string(),
  photo: z.string().nullable(), mfa: z.boolean(), passwordChanged: z.string(), appearance: z.record(z.string(), z.unknown()),
});
export const OkOut = z.object({ ok: z.boolean() });
export const PhotoOut = z.object({ photo: z.string().nullable() });
export const AppearanceOut = z.object({ appearance: z.record(z.string(), z.unknown()) });
export const MfaSetupOut = z.object({ uri: z.string(), secret: z.string(), backupCodes: z.array(z.string()) });
export const CodesOut = z.object({ backupCodes: z.array(z.string()) });
/** location: no geo lookup is configured, so it is null and the UI shows the ip. */
export const SessionsOut = z.array(z.object({ id: z.string(), name: z.string(), mobile: z.boolean(), current: z.boolean(), lastSeen: z.string(), ip: z.string().nullable(), location: z.string().nullable() }));
export class SecurityEventsQueryDto extends dto(z.object({ cursor: z.string().max(26).optional(), limit: z.coerce.number().int().min(1).max(100).default(30) })) {}
export const SecurityEventsOut = z.object({ items: z.array(z.object({ id: z.string(), at: z.string(), action: z.string(), label: z.string(), ip: z.string().nullable(), userAgent: z.string().nullable() })), nextCursor: z.string().nullable() });
