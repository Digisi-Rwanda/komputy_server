// Zod request/response schemas for leases/close (owner: N3). Money/rates: use `decimal` from core/http/dto.
import { z } from "zod";
import { RUN_STATES } from "@/domain/leases";
import { decimal, dto } from "@/core/http/dto";

export class StepDto extends dto(z.object({ note: z.string().max(2000).default(""), acceptWarning: z.boolean().default(false) })) {}
// shortcut: AP/bank CSV comes as text in the JSON body (Fastify body limit applies); move to a presigned upload if files grow past ~1 MB
export class PaymentsDto extends dto(z.object({ csv: z.string().max(5 * 1024 * 1024) })) {}
export class ConfirmScheduledDto extends dto(z.object({ note: z.string().max(2000).default("") })) {}
export class ResolveDto extends dto(z.object({ resolution: z.enum(["accrue", "event", "not_lease", "accepted", "variable"]), note: z.string().max(2000).default(""), leaseId: z.string().max(26).optional() })) {}
export class LockDto extends dto(z.object({ confirm: z.string().max(7) })) {}
export class ReopenDto extends dto(z.object({ reason: z.string().max(2000) })) {}

const Step = z.object({ id: z.string(), status: z.string(), doneBy: z.string().nullish(), doneAt: z.string().nullish(), note: z.string().nullish() });
const Payment = z.object({ id: z.string(), date: z.string(), vendor: z.string(), amount: decimal, reference: z.string(), leaseId: z.string().nullable(), leaseCode: z.string().nullable(), expected: decimal.nullable(), currency: z.string().nullable(), expectedFunctional: decimal.nullable(), paidIn: z.string().nullable(), match: z.string(), resolution: z.string().nullable(), resolutionNote: z.string().nullable(), resolvedBy: z.string().nullable() });
const Recon = z.object({ id: z.string(), label: z.string(), books: decimal, gl: decimal, ok: z.boolean(), diff: decimal });
export const PeriodsOut = z.array(z.object({ key: z.string(), status: z.string(), lockedBy: z.string().nullable(), lockedAt: z.string().nullable(), reopenLog: z.unknown(), closeStarted: z.boolean(), batchCode: z.string().nullable() }));
export const CloseOut = z.object({
  period: z.string(), periodStatus: z.string(), started: z.boolean(), startedBy: z.string().nullable(), startedAt: z.string().nullable(),
  steps: z.array(Step), batchId: z.string().nullable(), batchCode: z.string().nullable(), batchStatus: z.string().nullable(), payments: z.array(Payment), /** In the functional currency: a line paid in a lease's own currency is translated at the rate it was expected at. */ paymentsTotal: decimal,
  /** Realised exchange difference on foreign-lease rent paid in the functional currency (a loss is positive); posted when the batch is approved. */
  paymentsFx: decimal.default("0.00"),
  paymentsVariable: decimal.default("0.00"),
  issues: z.record(z.string(), z.object({ errors: z.array(z.string()), warnings: z.array(z.string()) })), reconciliations: z.array(Recon), sourceChecksum: z.string(),
});
export const OkOut = z.object({ ok: z.literal(true) });
export const RunOut = z.object({ state: z.enum(RUN_STATES), step: z.string().nullable(), errors: z.array(z.string()), warnings: z.array(z.string()), completed: z.array(z.string()) });
export const QueuedOut = z.object({ queued: z.literal(true) });
export const MatchOut = z.object({ matched: z.number(), unmatched: z.number() });
export const ConfirmedOut = z.object({ confirmed: z.number() });
