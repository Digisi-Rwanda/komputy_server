// Zod request/response schemas for ecl/runs (owner: N2). Money/rates: use `decimal` from core/http/dto.
import { z } from "zod";
import { dto, isoDate } from "@/core/http/dto";
import { ReconCheck, RunView } from "../shared";

const kind = z
  .string()
  .transform((s) => s.toUpperCase())
  .pipe(z.enum(["PD", "LGD", "EAD"]));

export const CreateRun = z.object({
  name: z.string().trim().min(1).max(200),
  description: z.string().max(2000).nullish(),
  reportingPeriod: z.string().trim().max(100).nullish(),
  reportingDate: isoDate.nullish(),
  currency: z.string().length(3).toUpperCase().optional(),
  combinePdFiles: z.boolean().optional(),
});
export class CreateRunDto extends dto(CreateRun) {}

export const UpdateRun = CreateRun.partial();
export class UpdateRunDto extends dto(UpdateRun) {}

export const ListRuns = z.object({
  status: z.string().max(200).optional(), // comma list of UI statuses, or "all"
  q: z.string().trim().max(100).optional(),
  year: z.string().max(200).optional(), // comma list of reporting years
  creator: z.string().max(2000).optional(), // comma list of user ids
  not: z.string().max(40).optional(), // comma list of status|year|creator to negate (IS NOT)
  cursor: z.string().max(64).optional(), // run id of the last row
  offset: z.coerce.number().int().min(0).max(1_000_000).optional(), // page paging (with `total`); cursor wins if both
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
export class ListRunsDto extends dto(ListRuns) {}
export const RunList = z.object({
  items: z.array(RunView),
  nextCursor: z.string().nullable(),
  total: z.number().int(),
  facets: z.object({
    year: z.array(z.object({ value: z.string(), n: z.number().int() })),
    creator: z.array(z.object({ value: z.string(), label: z.string(), n: z.number().int() })),
    status: z.array(z.object({ value: z.string(), n: z.number().int() })),
  }),
});

export const StartUpload = z.object({
  kind,
  filename: z.string().min(1).max(255),
  size: z.number().int().positive(),
  contentType: z
    .string()
    .max(200)
    .default(
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ),
});
export class StartUploadDto extends dto(StartUpload) {}
export const UploadPlan = z.object({
  fileId: z.string(),
  key: z.string(),
  uploadId: z.string(),
  partSize: z.number(),
  urls: z.array(z.string()),
});

export const CompleteUpload = z.object({
  fileId: z.string().min(1).max(64),
  uploadId: z.string().min(1).max(1024),
  parts: z
    .array(
      z.object({
        partNumber: z.number().int().min(1).max(10000),
        etag: z.string().min(1).max(200),
      }),
    )
    .min(1)
    .max(10000),
});
export class CompleteUploadDto extends dto(CompleteUpload) {}

export const UploadOut = z.object({
  id: z.string(),
  kind: z.string(),
  filename: z.string(),
  size: z.number(),
  sha256: z.string(),
  rows: z.number().nullable(),
  sheets: z.number().nullable(),
  status: z.string().nullable(),
  warningsAccepted: z.boolean(),
  at: z.string(),
  jobId: z.string().nullable(),
});

export const ValidateQuery = z.object({ scope: z.enum(["pd", "lgd", "ead"]) });
export class ValidateQueryDto extends dto(ValidateQuery) {}
export const JobOut = z.object({
  jobId: z.string(),
  runId: z.string(),
  scope: z.string(),
  status: z.string(),
  result: z.unknown().optional(),
  error: z.unknown().optional(),
});

export const AcceptWarnings = z.object({
  kind,
  comment: z.string().trim().max(2000).optional(),
});
export class AcceptWarningsDto extends dto(AcceptWarnings) {}
export const AcceptOut = z.object({
  kind: z.string(),
  accepted: z.number().int(),
});

export const Duplicate = z.object({ name: z.string().trim().min(1).max(200).nullish() });
export class DuplicateDto extends dto(Duplicate) {}

export const Rerun = z.object({
  name: z.string().trim().min(1).max(200).nullish(),
});
export class RerunDto extends dto(Rerun) {}

export const ComputeOut = z.object({
  runId: z.string(),
  status: z.string(),
  dispatched: z.boolean(),
});
export const Quota = z.object({
  state: z.string(),
  used: z.number().int(),
  limit: z.number().int().nullable(),
  unit: z.string(),
});
export const RunDetail = RunView.extend({
  inputs: z.array(UploadOut),
  validation: z.array(JobOut),
  reconciliation: z.array(ReconCheck),
  reportingPeriod: z.string().nullable(),
  description: z.string().nullable(),
  combinePdFiles: z.boolean(),
});
export const Ok = z.object({ ok: z.literal(true) });

export const PdPreviewOut = z.object({ status: z.enum(["none", "ready"]), engineVersion: z.string().nullable(), createdAt: z.string().nullable(), payload: z.unknown() });
