// Zod request/response schemas for ecl/setup (owner: N2). Haircut is a percent 0..100 (decimal string), thresholds are decimals.
import { z } from "zod";
import { decimal, dto } from "@/core/http/dto";

const name = z.string().trim().min(2).max(100);
export const CreateSegment = z.object({ name, code: z.string().trim().max(50).nullish() });
export class CreateSegmentDto extends dto(CreateSegment) {}
export const UpdateSegment = z.object({ name: name.optional(), code: z.string().trim().max(50).nullish(), isActive: z.boolean().optional() });
export class UpdateSegmentDto extends dto(UpdateSegment) {}
export const BatchSegments = z.object({ segments: z.array(CreateSegment).min(1).max(50) });
export class BatchSegmentsDto extends dto(BatchSegments) {}
export const SegmentOut = z.object({
  id: z.string(), name: z.string(), code: z.string().nullable(), active: z.boolean(), runsCount: z.number().int(), loans: z.number().int(),
  source: z.enum(["manual", "data"]), createdAt: z.string(), updated: z.string(),
});

const pct = z.union([z.number(), decimal]).transform(String).pipe(decimal).refine((v) => Number(v) >= 0 && Number(v) <= 100 && /^\d+(\.\d{1,2})?$/.test(v), "0 to 100, two decimals");
export const CreateCollateral = z.object({ name, haircut: pct, timeToRealize: z.number().int().min(0).max(600) });
export class CreateCollateralDto extends dto(CreateCollateral) {}
export const UpdateCollateral = CreateCollateral.partial().extend({ isActive: z.boolean().optional() });
export class UpdateCollateralDto extends dto(UpdateCollateral) {}
export const BatchCollateral = z.object({ items: z.array(CreateCollateral).min(1).max(50) });
export class BatchCollateralDto extends dto(BatchCollateral) {}
export const CollateralOut = z.object({ id: z.string(), name: z.string(), haircut: decimal, timeToRealize: z.number().int(), isActive: z.boolean(), usedLastRun: z.string().nullable(), createdAt: z.string(), updated: z.string() });

const rate = z.union([z.number(), decimal]).transform(String).pipe(decimal).refine((v) => Number(v) >= 0 && Number(v) <= 1, "0 to 1");
export const Thresholds = z.object({
  maxMonthGap: z.number().int().min(0).max(24), minTransitions: z.number().int().min(0).max(1_000_000),
  stage3ShareMin: rate, stage3ShareMax: rate, cureRateMin: rate, cureRateMax: rate, offbooksAbsBand: rate,
}).refine((t) => Number(t.stage3ShareMin) <= Number(t.stage3ShareMax) && Number(t.cureRateMin) <= Number(t.cureRateMax), { message: "Minimum must not exceed maximum." });
export class ThresholdsDto extends dto(Thresholds) {}
export const ThresholdsOut = z.object({
  values: z.record(z.string(), z.string()), defaults: z.record(z.string(), z.string()),
  rows: z.array(z.object({ id: z.string(), key: z.string(), label: z.string(), description: z.string(), unit: z.string(), group: z.string(), value: z.string(), def: z.string() })),
  updatedAt: z.string().nullable(),
  version: z.number().int(), changedBy: z.string().nullable(), changedAt: z.string(),
  /** Up to 10 previous versions, newest first; changedAt = when that version was saved. */
  history: z.array(z.object({ version: z.number().int(), changedBy: z.string().nullable(), changedAt: z.string(), values: z.record(z.string(), z.string()) })),
});
export const TemplateOut = z.object({ id: z.string(), kind: z.string(), name: z.string(), version: z.number().int(), isDefault: z.boolean(), hasFile: z.boolean(), mapping: z.unknown(), updatedAt: z.string() });
export const SetupOut = z.object({ segments: z.array(SegmentOut), collateral: z.array(CollateralOut), thresholds: ThresholdsOut, templates: z.array(TemplateOut) });
export const Ok = z.object({ ok: z.literal(true) });
export const Download = z.object({ url: z.string(), expiresAt: z.string() });
export const Defaults = z.object({ currency: z.string().length(3).toUpperCase(), reviewerId: z.string().min(1).max(64).nullable() });
export class DefaultsDto extends dto(Defaults) {}
export const DefaultsOut = Defaults.extend({ reviewers: z.array(z.object({ id: z.string(), name: z.string() })), updatedAt: z.string().nullable() });
