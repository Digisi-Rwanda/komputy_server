import { z } from "zod";
import { dto } from "@/core/http/dto";

export const Kind = z.enum(["runs", "leases", "access", "workspace", "security"]);
export const NotificationOut = z.object({ id: z.string(), kind: Kind, title: z.string(), meta: z.string(), at: z.string(), read: z.boolean(), action: z.string().optional(), href: z.string().optional() });
export const ListOut = z.object({ items: z.array(NotificationOut), muted: z.array(Kind), unread: z.number() });
export const UnreadOut = z.object({ unread: z.number() });
export const OkOut = z.object({ ok: z.boolean() });
export const PrefsOut = z.object({ matrix: z.record(z.string(), z.boolean()), digest: z.enum(["off", "daily", "weekly"]), muted: z.array(z.string()) });
export const MutedOut = z.object({ muted: z.array(z.string()) });

export class MarkReadDto extends dto(z.object({ ids: z.array(z.string().max(26)).max(200).optional() })) {}
export class MuteDto extends dto(z.object({ kind: Kind, muted: z.boolean() })) {}
export class PrefsDto extends dto(z.object({ cell: z.string().regex(/^[a-z]+:(app|email)$/).optional(), on: z.boolean().optional(), digest: z.enum(["off", "daily", "weekly"]).optional() })) {}
