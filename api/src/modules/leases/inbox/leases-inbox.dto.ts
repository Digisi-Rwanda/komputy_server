// Zod request/response schemas for leases/inbox (owner: N3). Money/rates: use `decimal` from core/http/dto.
import { z } from "zod";
import { decimal } from "@/core/http/dto";

export const Item = z.object({
  id: z.string(), type: z.enum(["lease", "setup", "event", "journal"]), title: z.string(), meta: z.string(), at: z.string().nullable(), by: z.string(), byId: z.string(),
  status: z.string(), due: z.boolean().optional(), leaseId: z.string().optional(), lease: z.string().optional(), version: z.number().optional(), rev: z.number().optional(),
  liability: decimal.nullish(), rou: decimal.nullish(), returnComment: z.string().optional(), setupKind: z.string().optional(), batchCode: z.string().optional(), period: z.string().optional(),
});
export const InboxOut = z.object({ waiting: z.array(Item), submitted: z.array(Item), done: z.array(Item) });
