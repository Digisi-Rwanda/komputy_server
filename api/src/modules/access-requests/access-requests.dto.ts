import { z } from "zod";
import { dto } from "@/core/http/dto";

export class AskAdminDto extends dto(z.object({ service: z.string().max(16), note: z.string().max(500).optional(), adminId: z.string().max(64).optional() })) {}
export class TrialDto extends dto(z.object({ service: z.string().max(16), ack: z.boolean() })) {}
export class MoreDto extends dto(z.object({ option: z.string().max(16), note: z.string().max(1000).optional() })) {}
export const RequestServiceSchema = z.object({ kind: z.enum(["capacity", "access", "extend", "waitlist"]), service: z.enum(["ecl", "leases", "credit-score", "ifrs17"]), need: z.string().max(40).optional(), amount: z.number().int().positive().max(100000).optional(), note: z.string().max(1000).optional() });
export class RequestServiceDto extends dto(RequestServiceSchema) {}
export const DecideSchema = z.object({ decision: z.enum(["approved", "declined", "forwarded"]), reply: z.string().max(500).optional() });
export class DecideDto extends dto(DecideSchema) {}
export const ContactSchema = z.object({
  name: z.string().max(2000), email: z.string().max(2000), company: z.string().max(2000), country: z.string().max(2000), services: z.array(z.string().max(16)).max(8), size: z.string().max(2000).default(""),
  message: z.string().max(4000).default(""), time: z.string().max(2000).default(""), consent: z.boolean(), topic: z.string().max(40).default(""), pkg: z.string().max(40).default(""), website: z.string().max(200).optional(),
});
export class ContactDto extends dto(ContactSchema) {}
export class SubscribeDto extends dto(z.object({ email: z.string().max(300), website: z.string().max(200).optional() })) {}
export class WaitlistDto extends dto(z.object({ email: z.string().max(300), service: z.string().max(16), website: z.string().max(200).optional() })) {}

export const RefOut = z.object({ ref: z.string(), to: z.string().optional() });
export const RequestOut = z.object({ id: z.string(), who: z.string(), initials: z.string(), title: z.string(), meta: z.string(), age: z.string(), kind: z.enum(["grant", "role", "service"]), status: z.enum(["open", "approved", "declined", "forwarded"]), note: z.string().optional(), current: z.string(), requested: z.string() });
export const OkOut = z.object({ ok: z.boolean() });
export const ContactOut = z.object({ reference: z.string(), name: z.string() });
export const EmailOut = z.object({ email: z.string() });
export const LockedOut = z.object({ admins: z.array(z.object({ id: z.string(), name: z.string() })), pending: z.object({ ref: z.string(), at: z.string() }).nullable() });
