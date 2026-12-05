import { z } from "zod";
import { dto, isoDate } from "@/core/http/dto";

export const FilterSchema = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50), before: z.string().max(26).optional(), service: z.string().max(16).optional(), actor: z.string().max(80).optional(), q: z.string().max(120).optional(), from: isoDate.optional(), to: isoDate.optional() });
export class FilterDto extends dto(FilterSchema) {}
export const EventOut = z.object({ id: z.string(), at: z.string(), actor: z.string(), initials: z.string(), action: z.string(), object: z.string(), service: z.string(), staff: z.boolean(), actorId: z.string().nullable(), requestId: z.string().nullable(), ip: z.string().nullable(), userAgent: z.string().nullable(), before: z.unknown(), after: z.unknown() });
export const PageOut = z.object({ items: z.array(EventOut), nextCursor: z.string().nullable(), total: z.number() });
export const VerifyOut = z.object({ ok: z.boolean(), brokenAt: z.number().nullable() });
