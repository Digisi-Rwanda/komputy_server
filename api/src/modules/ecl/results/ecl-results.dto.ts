// Zod request/response schemas for ecl/results (owner: N2). Every amount/rate is a decimal string from SQL.
import { z } from "zod";
import { decimal, dto } from "@/core/http/dto";
import { ReconCheck, RunView } from "../shared";

const d = decimal;
const dn = decimal.nullable();
export const LoansQuery = z.object({
  segment: z.string().max(100).optional(), stage: z.coerce.number().int().min(1).max(3).optional(), q: z.string().trim().max(100).optional(),
  minEcl: decimal.optional(), capped: z.enum(["true", "false"]).optional(), cursor: z.string().max(400).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100), sort: z.enum(["loan", "ecl"]).default("loan"),
});
export class LoansQueryDto extends dto(LoansQuery) {}
export const LoanRow = z.object({ id: z.string(), customer: z.string(), segment: z.string(), stage: z.number().int(), outstanding: d, ead: d, pd: d, lgd: d, ecl: d, capped: z.boolean() });
export const LoanPage = z.object({ rows: z.array(LoanRow), next: z.string().nullable(), total: z.number().int() });
/** C2 / N2 month row; df = Discounted ECL / Credit Loss (or (1 + EIR/12)^-m when the loss is 0). */
export const RundownRow = z.object({ m: z.number().int(), date: z.string(), ead: d, pd: d, lgd: d, df: d, ecl: d });
export const EadStep = z.object({
  m: z.number().int(), date: z.string(), sinceOrigination: z.number().int(), instalment: d, balance: d, missed: z.number().int(), ead: d,
  pd: d, pdRule: z.string().nullable(), cureRate: dn, collateral: d, lgw: d, lgd: d, loss: d, df: d, discounted: d,
});
export const EadLoan = z.object({
  id: z.string(), customer: z.string(), segment: z.string(), stage: z.number().int(), reportingDate: z.string(), outstanding: d, discountedCollateral: d,
  treatment: z.string().nullable(), eclBeforeCap: d, ecl: d, capped: z.boolean(), months: z.number().int(), steps: z.array(EadStep),
});
export const LgdLoansQuery = z.object({
  coverage: z.enum(["none", "partial", "full"]).optional(), q: z.string().trim().max(100).optional(), cursor: z.string().max(400).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});
export class LgdLoansQueryDto extends dto(LgdLoansQuery) {}
/** coverage = discounted collateral / outstanding; band none (0), full (>= 1), partial otherwise. */
export const LgdLoanRow = z.object({ id: z.string(), customer: z.string(), segment: z.string(), stage: z.number().int(), outstanding: d, eir: d, discountedCollateral: d, coverage: dn, band: z.enum(["none", "partial", "full"]) });
export const LgdLoanPage = z.object({ rows: z.array(LgdLoanRow), next: z.string().nullable(), total: z.number().int(), counts: z.object({ none: z.number().int(), partial: z.number().int(), full: z.number().int() }) });
export const LgdCollateral = z.object({ type: z.string(), value: d, allocated: d, haircut: dn, years: dn, factor: d, discounted: d });
/** Step 1 walk: proportion = outstanding / customer exposure; allocated = proportion x value; discounted = allocated x factor. `collateral` is empty for runs computed before the detail was stored (detailStored=false). */
export const LgdLoan = LgdLoanRow.extend({ reportingDate: z.string(), customerExposure: dn, proportion: dn, lgw: d, detailStored: z.boolean(), collateral: z.array(LgdCollateral) });
export const PdHistoryQuery = z.object({ offset: z.coerce.number().int().min(0).default(0), limit: z.coerce.number().int().min(1).max(5000).default(1000) });
export class PdHistoryQueryDto extends dto(PdHistoryQuery) {}
export const PdHistoryRow = z.object({ id: z.string(), month: z.string(), monthKey: z.string(), from: z.union([z.number(), z.string()]), to: z.union([z.number(), z.string()]), final: z.boolean(), flag: z.enum(["EC-16", "EC-17"]).nullable() });
export const PdHistory = z.object({ segment: z.string(), available: z.boolean(), total: z.number().int(), counts: z.object({ "EC-16": z.number().int(), "EC-17": z.number().int() }), rows: z.array(PdHistoryRow) });
export const LoanDetail = z.object({
  id: z.string(), customer: z.string(), segment: z.string(), stage: z.number().int(), reportingDate: z.string(), outstanding: d, eclBeforeCap: d, ecl: d,
  capped: z.boolean(), discountedCollateral: d, eir: dn, treatment: z.string().nullable(), pdRule: z.string().nullable(),
  schedule: z.array(z.object({ month: z.string(), sinceOrigination: z.number().int(), balance: d, ead: d, pd: d, lgd: d, loss: d, discounted: d })),
  rundown: z.array(RundownRow),
});

export const ExceptionsQuery = z.object({ category: z.string().max(60).optional(), dataset: z.string().max(20).optional(), q: z.string().trim().max(100).optional(), cursor: z.string().max(200).optional(), limit: z.coerce.number().int().min(1).max(1000).default(200) });
export class ExceptionsQueryDto extends dto(ExceptionsQuery) {}
export const ExceptionRow = z.object({ id: z.string(), category: z.string(), dataset: z.string(), loan: z.string(), customer: z.string(), rule: z.string(), detail: z.string(), impact: z.string(), value: z.string(), amount: d });
export const ExceptionPage = z.object({ rows: z.array(ExceptionRow), next: z.string().nullable(), total: z.number().int(), counts: z.record(z.string(), z.number().int()) });

export const SegmentRow = z.object({ segment: z.string(), loans: z.number().int(), exposure: d, ecl: d, coverage: dn, delta: dn, stages: z.array(d) });
export const Summary = RunView.extend({ segments: z.array(SegmentRow), reconciliation: z.array(ReconCheck), priorRunId: z.string().nullable() });
export const Explorer = z.object({
  loans: z.number().int(), ecl: d, exposure: d, cureRate: dn, avgLgd: dn,
  stages: z.array(z.object({ stage: z.number().int(), ecl: d, exposure: d, share: d })),
  sizes: z.array(z.object({ bucket: z.string(), ecl: d })),
  top: z.array(z.object({ id: z.string(), customer: z.string(), segment: z.string(), stage: z.number().int(), outstanding: d, ecl: d, capped: z.boolean() })),
});
export const ExplorerQuery = z.object({ segment: z.string().max(100).optional(), top: z.coerce.number().int().min(1).max(100).default(10) });
export class ExplorerQueryDto extends dto(ExplorerQuery) {}

export const MovementStep = z.object({ label: z.string(), value: d, kind: z.literal("total").optional() });
export const Comparison = z.object({
  /** 4x4 loan counts: rows = stage in A then "New in B", cols = stage in B then "Derecognised" (see migrationLabels). */
  a: z.string(), b: z.string(), migration: z.array(z.array(z.number().int())), migrationLabels: z.object({ rows: z.array(z.string()), cols: z.array(z.string()) }), movement: z.array(MovementStep),
  /** Top 20 loans by |eclB - eclA|; a null stage = not in that run. */
  movers: z.array(z.object({ loanId: z.string(), segment: z.string(), stageA: z.number().int().nullable(), stageB: z.number().int().nullable(), eclA: d, eclB: d })),
  segments: z.array(z.object({ segment: z.string(), a: d, b: d, delta: dn })),
});
export const CompareQuery = z.object({ a: z.string().min(1).max(64), b: z.string().min(1).max(64) });
export class CompareQueryDto extends dto(CompareQuery) {}

export const PdMatrixQuery = z.object({ segment: z.string().max(100).optional(), month: z.coerce.number().int().min(1).max(600).default(1) });
export class PdMatrixQueryDto extends dto(PdMatrixQuery) {}
export const PdMatrix = z.object({ segment: z.string().nullable(), segments: z.array(z.string()), month: z.number().int(), rows: z.array(z.string()), cols: z.array(z.string()), values: z.array(z.array(d)), cureRate: dn });

export const TrendPoint = z.object({ runId: z.string(), month: z.string(), reportingDate: z.string(), s1: d, s2: d, s3: d, total: d });
export const AuditRow = z.object({ at: z.string(), actor: z.string(), initials: z.string(), action: z.string(), object: z.string(), service: z.string() });
export const Input = z.object({ id: z.string(), kind: z.string(), filename: z.string(), sha256: z.string(), size: z.number(), rows: z.number().nullable(), sheets: z.number().nullable(), status: z.string().nullable(), warningsAccepted: z.boolean(), at: z.string() });
export const Output = z.object({ id: z.string(), kind: z.string(), filename: z.string(), sha256: z.string(), size: z.number(), at: z.string() });
export const Methodology = z.object({
  engine: z.string(), releaseDate: z.string().nullable(), reportingDate: z.string().nullable(), currency: z.string(), combinePdFiles: z.boolean(), inputHashes: z.unknown(),
  thresholds: z.array(z.object({ id: z.string(), key: z.string(), label: z.string(), value: z.string() })),
  collateral: z.array(z.object({ name: z.string(), haircut: d, timeToRealize: z.number().int() })),
  segments: z.array(z.string()), stages: z.array(z.object({ stage: z.number().int(), horizon: z.string(), pdRule: z.string() })),
});
export const Dashboard = z.object({
  latest: RunView.nullable(), prior: RunView.nullable(), segments: z.array(SegmentRow), trend: z.array(TrendPoint),
  movement: z.array(MovementStep), pdMatrix: PdMatrix.nullable(),
  counts: z.object({ needsReview: z.number().int(), failed: z.number().int(), inProgress: z.number().int() }),
});
export class TrendQueryDto extends dto(z.object({ months: z.coerce.number().int().min(1).max(120).default(12) })) {}
