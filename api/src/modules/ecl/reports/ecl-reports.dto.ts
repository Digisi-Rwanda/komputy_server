// Zod request/response schemas for ecl/reports (owner: N2).
import { z } from "zod";
import { dto } from "@/core/http/dto";

export const GenerateReport = z.object({
  kind: z.enum(["stage", "rollforward", "coverage", "exceptions", "recon", "board", "pd_calcs", "ecl_preview"]),
  format: z.enum(["xlsx", "csv"]).default("xlsx"),
  compareRunId: z.string().min(1).max(64).nullish(),
});
export class GenerateReportDto extends dto(GenerateReport) {}
export const Bundle = z.object({ kind: z.enum(["workbooks", "inputs"]).default("workbooks") });
export class BundleDto extends dto(Bundle) {}
export const Queued = z.object({ queued: z.literal(true), runId: z.string(), kind: z.string(), jobId: z.string().optional() });
export const ExportStatus = z.object({ jobId: z.string(), status: z.enum(["pending", "ready", "failed"]), fileId: z.string().nullable(), error: z.string().nullable() });
export const Kinds = z.array(z.object({ id: z.string(), name: z.string(), twoRuns: z.boolean(), description: z.string(), formats: z.array(z.enum(["xlsx", "csv"])), format: z.enum(["xlsx", "csv"]), size: z.string() }));
/** G1: id = export id (older exports: the file id); download with fileId. kind = report kind or bundle_workbooks|bundle_inputs; run null for exports made before tracking. */
export const Exports = z.object({
  items: z.array(z.object({ id: z.string(), fileId: z.string().nullable(), name: z.string(), purpose: z.string(), by: z.string().nullable(), at: z.string(), status: z.enum(["ready", "pending", "failed"]), size: z.number().nullable(), error: z.string().nullable(), kind: z.string().nullable(), run: z.object({ id: z.string(), ref: z.string().nullable() }).nullable() })),
  nextCursor: z.string().nullable(),
});
export class ExportsQueryDto extends dto(z.object({ cursor: z.string().max(200).optional(), limit: z.coerce.number().int().min(1).max(200).default(50) })) {}
export const Download = z.object({ url: z.string(), expiresAt: z.string() });
