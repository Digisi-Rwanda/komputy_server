import { z } from "zod";
import { dto } from "@/core/http/dto";

export const SaveSchema = z.object({ task: z.string().regex(/^[a-z-]{2,32}$/).optional(), done: z.boolean().optional(), dismissed: z.boolean().optional() });
export class SaveDto extends dto(SaveSchema) {}
export const MeSchema = z.object({ welcomed: z.boolean().optional(), tourStep: z.number().int().min(0).max(20).nullable().optional(), sampleRun: z.enum(["none", "running", "done"]).optional(), collapsed: z.array(z.string().max(32)).max(20).optional() });
export class MeDto extends dto(MeSchema) {}
export const OnboardingOut = z.object({ done: z.array(z.string()), dismissed: z.boolean(), welcomed: z.boolean(), tourStep: z.number().nullable(), sampleRun: z.enum(["none", "running", "done"]), collapsed: z.array(z.string()) });
