// Zod request/response schemas for leases/imports (owner: N3). Money/rates: use `decimal` from core/http/dto.
import { z } from "zod";
import { dto } from "@/core/http/dto";

export class MappingDto extends dto(z.object({ mapping: z.record(z.string(), z.string().max(200)) })) {}
export class ImportSubmitDto extends dto(z.object({ approverId: z.string().max(26) })) {}

const Issue = z.object({ severity: z.string(), column: z.string().nullish(), message: z.string() });
const Row = z.object({ row: z.number(), ref: z.string(), name: z.string(), values: z.record(z.string(), z.unknown()), issues: z.array(Issue), action: z.string(), leaseId: z.string().nullable(), outcome: z.string().nullable(), outcomeMessage: z.string().nullable() });
export const Batch = z.object({
  id: z.string(), fileName: z.string(), sha256: z.string(), size: z.number(), status: z.string(), progress: z.number().int().min(0).max(100).describe("percent 0-100 of the current stage (parse, validate or commit)"), headers: z.array(z.string()), mapping: z.record(z.string(), z.string()),
  warningsAccepted: z.boolean(), createdBy: z.string(), createdByName: z.string(), createdAt: z.string().nullable(), committedBy: z.string().nullable(), committedAt: z.string().nullable(), templateVersion: z.string(),
  rowCount: z.number(), errors: z.number(), warnings: z.number(), rows: z.array(Row).optional(),
});
export const BatchesOut = z.array(Batch);
export const CreatedImportOut = z.object({ id: z.string(), upload: z.object({ fileId: z.string(), key: z.string(), url: z.string().optional(), expiresAt: z.string().optional(), uploadId: z.string().optional(), partSize: z.number().optional(), urls: z.array(z.string()).optional() }) });
export const FieldsOut = z.array(z.object({ key: z.string(), label: z.string(), required: z.boolean() }));
export const DownloadOut = z.object({ url: z.string(), fileName: z.string() });
export const OkOut = z.object({ ok: z.literal(true) });
export const SubmittedOut = z.object({ submitted: z.number() });
