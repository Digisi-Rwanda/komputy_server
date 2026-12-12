import { z } from "zod";
import { dto } from "@/core/http/dto";

const Rule = z.object({
  id: z.string(), key: z.string(), version: z.number(), framework: z.string(), ref: z.string(), title: z.string(), summary: z.string(),
  params: z.record(z.string(), z.unknown()), applies: z.string(), change: z.string(), effectiveFrom: z.string(), status: z.string(),
  source: z.string(), uploadId: z.string().nullable(), quote: z.string().nullable(), page: z.number().nullable(),
  createdAt: z.string(), approvedAt: z.string().nullable(),
});
const Upload = z.object({ id: z.string(), fileName: z.string(), status: z.string(), message: z.string().nullable(), proposals: z.number(), model: z.string().nullable(), cost: z.string().nullable(), createdAt: z.string() });
export const RulebookOut = z.object({ today: z.string(), rules: z.array(Rule), inForce: z.array(z.string()), uploads: z.array(Upload) });
export const InForceOut = z.object({ today: z.string(), framework: z.enum(["IFRS16", "SMES"]), rules: z.array(Rule), upcoming: z.array(Rule) });

const Fields = {
  framework: z.string().min(1).max(32), ref: z.string().min(1).max(200), title: z.string().min(1).max(200), summary: z.string().min(1).max(4000),
  params: z.record(z.string(), z.unknown()), applies: z.enum(["calculation", "check", "disclosure", "guidance"]), effectiveFrom: z.iso.date(),
};
export class RuleDraftDto extends dto(z.object({ key: z.string().regex(/^[a-z][a-z0-9_]{2,63}$/, "Use lower_case_words"), change: z.enum(["new", "amend", "withdraw"]), ...Fields })) {}
export class RulePatchDto extends dto(z.object(Fields).partial()) {}
export class RuleUploadDto extends dto(z.object({ name: z.string().min(1).max(200), size: z.number().int().min(1), contentType: z.string().max(100) })) {}
export class RuleCompleteDto extends dto(z.object({ parts: z.array(z.object({ partNumber: z.number().int().min(1), etag: z.string().max(200) })).optional() })) {}
export const RuleUploadOut = z.object({ id: z.string(), url: z.string().optional(), uploadId: z.string().optional(), partSize: z.number().optional(), urls: z.array(z.string()).optional() });
export const IdOut = z.object({ id: z.string() });
export const OkOut = z.object({ ok: z.literal(true) });
export const FileOut = z.object({ url: z.string(), fileName: z.string() });
