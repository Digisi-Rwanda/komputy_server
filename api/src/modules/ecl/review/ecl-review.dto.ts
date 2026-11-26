// Zod request/response schemas for ecl/review (owner: N2).
import { z } from "zod";
import { dto } from "@/core/http/dto";

export const Decision = z.object({ comment: z.string().trim().max(2000).nullish() });
export class DecisionDto extends dto(Decision) {}
export const Required = z.object({ comment: z.string().trim().min(3).max(2000) });
export class RequiredDto extends dto(Required) {}
export const Submit = Decision.extend({ reviewerId: z.string().min(1).max(64).nullish() });
export class SubmitDto extends dto(Submit) {}

export const ReviewOut = z.object({
  runId: z.string(), state: z.string(), lockedAt: z.string().nullable(), signedOffAt: z.string().nullable(),
  preparedBy: z.string(), preparedById: z.string(), reviewer: z.string().nullable(), reviewerId: z.string().nullable(),
  canSignOff: z.boolean(),
  events: z.array(z.object({ id: z.string(), action: z.string(), comment: z.string().nullable(), by: z.string(), byId: z.string(), initials: z.string(), at: z.string() })),
});
export const Reviewers = z.array(z.object({ id: z.string(), name: z.string(), initials: z.string() }));
