import { z } from "zod";

export const EntitlementOut = z.object({ service: z.string(), state: z.string(), trialEndsAt: z.string().optional(), quota: z.object({ used: z.number(), limit: z.number(), unit: z.string() }).optional() });
export const CardOut = z.object({ id: z.enum(["ecl", "leases"]), name: z.string(), state: z.string(), tone: z.string(), dates: z.string(), meters: z.array(z.tuple([z.string(), z.number(), z.number()])), watermark: z.boolean(), clientMessage: z.string().nullable() });
export const ServicesOut = z.object({ cards: z.array(CardOut), notEnabled: z.array(z.string()), history: z.array(z.tuple([z.string(), z.string(), z.string(), z.string()])), accountManager: z.object({ name: z.string(), email: z.string() }).nullable(), waitlist: z.array(z.string()) });
/** G10: used = active + disabled members, invited = pending invites; limit = entitlement limits.seats (null = no seat cap on the plan). */
export const SeatsOut = z.object({ used: z.number().int(), invited: z.number().int(), limit: z.number().int().nullable() });
