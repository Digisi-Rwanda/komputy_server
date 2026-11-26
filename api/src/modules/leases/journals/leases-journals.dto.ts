// Zod request/response schemas for leases/journals (owner: N3). Money/rates: use `decimal` from core/http/dto.
import { z } from "zod";
import { decimal, dto } from "@/core/http/dto";

export class PostDto extends dto(z.object({ erpRef: z.string().max(100) })) {}

const Summary = z.object({
  id: z.string(), code: z.string(), period: z.string(), type: z.string(), status: z.string(), lines: z.number(), total: decimal, erpRef: z.string().nullable(),
  createdBy: z.string(), createdAt: z.string().nullable(), approvedBy: z.string().nullable(), approvedAt: z.string().nullable(), exportedAt: z.string().nullable(),
  postedBy: z.string().nullable(), postedAt: z.string().nullable(), reversalOf: z.string().nullable(), reversedBy: z.string().nullable(), idempotencyKey: z.string(), sourceRevs: z.string(),
});
export const BatchesOut = z.array(Summary);
export const BatchOut = Summary.extend({
  accounts: z.array(z.object({ account: z.string(), glAccount: z.string(), label: z.string(), debit: decimal, credit: decimal })),
  lineItems: z.array(z.object({ leaseId: z.string(), leaseCode: z.string(), account: z.string(), glAccount: z.string(), kind: z.string(), debit: decimal, credit: decimal, catchUp: z.boolean() })),
});
export const DownloadOut = z.object({ url: z.string(), fileName: z.string() });
export const OkOut = z.object({ ok: z.literal(true) });
