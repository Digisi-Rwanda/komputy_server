// Zod request/response schemas for leases/setup (owner: N3). Money/rates: use `decimal` from core/http/dto.
import { z } from "zod";
import { dto } from "@/core/http/dto";

export const EntityIn = z.object({ name: z.string().max(200), bookName: z.string().max(200), currency: z.string().max(8), country: z.string().max(100).optional(), fyStartMonth: z.coerce.number().int().optional(), framework: z.enum(["IFRS16", "SMES"]).optional(),
  ifrs18From: z.string().regex(/^\d{4}-\d{2}-01$/).nullable().optional(), interestPaidActivity: z.enum(["financing", "operating"]).optional() });
export class EntityDto extends dto(EntityIn) {}
export const PeriodIn = z.object({ key: z.string().max(7) });
export class PeriodDto extends dto(PeriodIn) {}
export const SetupIn = z.object({ data: z.record(z.string(), z.unknown()).default({}), effectiveFrom: z.string().max(10), reason: z.string().max(2000).default("") });
export class SetupDto extends dto(SetupIn) {}
export const DecisionIn = z.object({ approve: z.boolean(), comment: z.string().max(2000).default("") });
export class SetupDecisionDto extends dto(DecisionIn) {}

const Setup = z.looseObject({ kind: z.string(), version: z.number(), effectiveFrom: z.string(), status: z.string(), reason: z.string(), createdBy: z.string(), createdAt: z.string().nullable(), approvedBy: z.string().nullable(), approvedAt: z.string().nullable() });
const Member = z.object({ id: z.string(), name: z.string(), initials: z.string(), role: z.string(), title: z.string() });
export const SetupOut = z.object({
  status: z.object({ entity: z.boolean(), periods: z.boolean(), policy: z.boolean(), rates: z.boolean(), gl: z.boolean() }),
  steps: z.array(z.object({ id: z.string(), label: z.string(), status: z.enum(["approved", "pending", "draft", "not-started"]) })),
  entity: z.object({ id: z.string(), name: z.string(), currency: z.string(), country: z.string(), fyStartMonth: z.number(),
    ifrs18From: z.string().nullable(), ifrs18Required: z.string(), interestPaidActivity: z.enum(["financing", "operating"]) }).nullable(),
  book: z.object({ id: z.string(), entityId: z.string(), name: z.string(), framework: z.string(), standardVersion: z.string() }).nullable(),
  periods: z.array(z.object({ key: z.string(), status: z.string(), lockedBy: z.string().nullable(), lockedAt: z.string().nullable(), reopenLog: z.unknown() })),
  policies: z.array(Setup), curves: z.array(Setup), gl: z.array(Setup), fx: z.array(Setup),
  members: z.array(Member), meId: z.string(), role: z.string(),
});
export const VersionOut = z.object({ version: z.number() });
export const OkOut = z.object({ ok: z.literal(true) });
export const EntityOut = z.object({ ok: z.literal(true), recalculated: z.number() });
