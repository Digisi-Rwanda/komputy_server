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
export const Kinds = z.array(z.object({ id: z.string(), name: z.string(), twoRuns: z.boolean() }));
export const Exports = z.array(z.object({ id: z.string(), name: z.string(), purpose: z.string(), by: z.string().nullable(), at: z.string(), status: z.enum(["ready", "pending"]), size: z.number().nullable() }));
export const Download = z.object({ url: z.string(), expiresAt: z.string() });
