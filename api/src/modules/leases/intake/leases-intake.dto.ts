// Zod request/response schemas for leases/intake (LEASE_INTAKE_API.md).
import { z } from "zod";
import { dto } from "@/core/http/dto";
import { CompleteIn, UploadIn } from "../common";

const FieldValue = z.object({ value: z.string().nullable(), source: z.enum(["sheet", "ai", "form", "user"]), page: z.number().optional(), quote: z.string().optional(), confidence: z.enum(["high", "medium", "low"]).optional(), note: z.string().optional() });
const Row = z.record(z.string(), FieldValue);
const Issue = z.object({ field: z.string(), level: z.enum(["error", "warning"]), message: z.string(), code: z.string().optional() });
export const ItemOut = z.object({
  id: z.string(), ref: z.string(), name: z.string(), status: z.string(), action: z.enum(["create", "amend"]),
  target: z.object({ id: z.string(), code: z.string(), name: z.string() }).nullable().optional(), documentId: z.string().nullable(), fileName: z.string().nullable(),
  fields: Row, arrays: z.object({ payments: z.array(Row), options: z.array(Row), components: z.array(Row) }), issues: z.array(Issue), leaseId: z.string().nullable(), waitsFor: z.string().nullable().default(null), message: z.string().optional(),
  model: z.string().optional(), tokens: z.number().optional(), cost: z.number().optional(),
});
const Sheet = z.object({ sheet: z.string(), role: z.enum(["leases", "payments", "options", "components", "documents", "ignore"]), columns: z.record(z.string(), z.string().nullable()), samples: z.record(z.string(), z.array(z.string())).optional() });
export const BatchOut = z.object({
  code: z.string(), kind: z.enum(["sheet", "documents"]), status: z.string(), progress: z.number(), total: z.number(), createdAt: z.string(), createdBy: z.string(), fileNames: z.array(z.string()),
  counts: z.object({ ready: z.number(), needs_review: z.number(), error: z.number(), approved: z.number(), created: z.number(), waiting: z.number().default(0) }),
  mapping: z.array(Sheet).optional(), preset: z.string().nullable().optional(), items: z.array(ItemOut).optional(),
});
export const BatchesOut = z.array(BatchOut);
export const MODELS = ["qwen", "llama", "sonnet", "opus"] as const;
export const SettingsOut = z.object({
  aiEnabled: z.boolean(), model: z.enum(MODELS), fallback: z.boolean(), configured: z.boolean(),
  providers: z.object({ cloudflare: z.boolean(), anthropic: z.boolean() }),
  spend: z.object({ month: z.string(), contracts: z.number(), cost: z.number() }),
});
export const FieldsOut = z.array(z.object({ key: z.string(), label: z.string(), group: z.string(), required: z.boolean(), kind: z.string(), options: z.array(z.string()).optional() }));
export const PresetsOut = z.array(z.object({ id: z.string(), label: z.string(), description: z.string() }));
export const DownloadOut = z.object({ url: z.string(), fileName: z.string() });
export const FileOut = z.object({ url: z.string(), contentType: z.string().optional(), fileName: z.string() });
export const CreatedOut = z.object({ code: z.string(), uploads: z.array(z.object({ name: z.string(), fileId: z.string(), url: z.string().optional(), uploadId: z.string().optional(), partSize: z.number().optional(), urls: z.array(z.string()).optional() })) });
export const DraftOut = z.object({ leaseId: z.string(), waiting: z.boolean().optional() });

export const MAX_FILES = 200;
export const CreateIn = z.object({ kind: z.enum(["sheet", "documents"]), files: z.array(UploadIn).min(1).max(MAX_FILES) });
export const CompleteAllIn = z.object({ files: z.array(CompleteIn.extend({ uploadId: z.string().max(1000).optional() })).min(1).max(MAX_FILES) });
export const MappingIn = z.object({ mapping: z.array(Sheet.omit({ samples: true })).min(1).max(50), preset: z.string().max(80).nullish(), saveAs: z.string().min(1).max(80).optional() });
const Cell = z.string().max(2000).nullable();
const Cells = z.array(z.record(z.string().max(40), Cell)).max(500);
export const PatchItemIn = z.object({ leaseId: z.string().max(26).optional(), fields: z.record(z.string().max(40), Cell).optional(), arrays: z.object({ payments: Cells.optional(), options: Cells.optional(), components: Cells.optional() }).optional() });

export class CreateDto extends dto(CreateIn) {}
export class CompleteAllDto extends dto(CompleteAllIn) {}
export class MappingDto extends dto(MappingIn) {}
export class PatchItemDto extends dto(PatchItemIn) {}
/** Changes to existing leases go straight to a reviewer, like a change made on the lease page. */
export const ConfirmIn = z.object({ approverId: z.string().max(26).optional() });
export class ConfirmDto extends dto(ConfirmIn) {}
