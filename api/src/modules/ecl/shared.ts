// Shared ECL reads (owner: N2): run lookup and the web-shaped Run view (engine runs/views.py), computed in SQL.
import { and, eq, isNull, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import type { Tx } from "@/core/db/db";
import type { SessionUser } from "@/core/http/context";
import { tenantScoped } from "@/core/db/tenant";
import { decimal } from "@/core/http/dto";
import { AppError, notFound } from "@/core/http/errors";
import { eclRuns } from "@/db/schema";
import {
  STEP_LABEL,
  uiStatus,
  wizardStep,
  type Refusal,
  type UploadLike,
} from "@/domain/ecl";

export const fail = (r: Refusal) => new AppError(r.status, r.code, r.message);
export const rows = async <T>(tx: Tx, q: SQL) =>
  (await tx.execute(q)) as unknown as T[];
export const SAMPLE_PERIOD = "Sample data";
/** ecl_templates kind holding the workspace run defaults (currency, reviewer) in `mapping`. */
export const DEFAULTS_KIND = "DEFAULTS";
/** Stage text ("Stage 1" | "1") → 1..3, in SQL. */
export const stageNo = (col: SQL) =>
  sql`nullif(regexp_replace(${col}, '\\D', '', 'g'), '')::int`;

export async function getRun(
  tx: Tx,
  tenantId: string,
  id: string,
  forUpdate = false,
) {
  const q = tenantScoped(tx, eclRuns, tenantId).select(
    and(eq(eclRuns.id, id), isNull(eclRuns.deletedAt)),
  );
  const [run] = await (forUpdate ? q.for("update") : q);
  if (!run) throw notFound("Run");
  return run;
}
export type RunRow = Awaited<ReturnType<typeof getRun>>;

export const StageOut = z.object({
  stage: z.number().int(),
  ecl: decimal,
  exposure: decimal,
  share: decimal,
  loans: z.number().int(),
});
export const RunView = z.object({
  id: z.string(),
  ref: z.string(),
  name: z.string(),
  reportingDate: z.string(),
  status: z.string(),
  dbStatus: z.string(),
  engine: z.string(),
  currency: z.string(),
  totalEcl: decimal.nullable(),
  exposure: decimal.nullable(),
  coverage: decimal.nullable(),
  deltaVsPrior: decimal.nullable(),
  stages: z.array(StageOut),
  loans: z.number().int(),
  exceptions: z.number().int(),
  checksPassed: z.number().int(),
  checksTotal: z.number().int(),
  createdBy: z.string(),
  createdById: z.string(),
  reviewer: z.string().nullable(),
  reviewerId: z.string().nullable(),
  signedOffAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  step: z.number().int().optional(),
  stepLabel: z.string().optional(),
  failure: z
    .object({
      stage: z.string().nullable(),
      message: z.string(),
      ref: z.string().nullable(),
      at: z.string().nullable(),
      /** Loans in the exposure (EAD) input, the scope the failure blocked; null when not uploaded. */
      affectedLoans: z.number().int().nullable(),
    })
    .nullable(),
  progress: z.unknown().nullable(),
  locked: z.boolean(),
  supersedes: z.string().nullable(),
  sample: z.boolean(),
  warnings: z.array(z.string()),
});
export type RunViewT = z.infer<typeof RunView>;
/** C1: reconChecks() shape; engine rows carry expected/actual/difference + detail, seeded rows formula + rows. */
export const ReconCheck = z.object({
  name: z.string(), passed: z.boolean(), expected: z.number().nullable(), actual: z.number().nullable(), difference: z.number().nullable(),
  detail: z.string().nullable(), formula: z.string().nullable(), rows: z.array(z.tuple([z.string(), z.string()])),
});


type ViewRow = {
  id: string;
  ref: string;
  name: string;
  reporting_date: string | null;
  reporting_period: string | null;
  status: string;
  engine_version: string;
  currency: string;
  total_ecl: string | null;
  exposure: string | null;
  coverage: string | null;
  delta: string | null;
  stages: { stage: number; ecl: string; exposure: string; loans: number; share: string | null }[] | null;
  loans: number;
  exceptions: number;
  checks_passed: number;
  checks_total: number;
  by_name: string | null;
  created_by_user_id: string;
  reviewer_name: string | null;
  reviewed_by_user_id: string | null;
  signed_off_at: Date | null;
  created_at: Date;
  updated_at: Date;
  failure_stage: string | null;
  failure_message: string | null;
  failure_ref: string | null;
  finished_at: Date | null;
  engine_progress: unknown;
  locked_at: Date | null;
  supersedes_run_id: string | null;
  uploads: (UploadLike & { rows: number | null })[] | null;
  run_warnings: unknown;
  validating: boolean;
};

const iso = (d: Date | string | null) => (d ? new Date(d).toISOString() : null);

/** List filters; each list is "in", or "not in" when `not` names that key (the table's IS / IS NOT). */
export type RunFilter = { statuses?: string[]; years?: string[]; creators?: string[]; q?: string; not?: ("status" | "year" | "creator")[] };
const inOrNot = (col: SQL, v: string[], neg?: boolean) => (neg ? sql`${col} not in ${v}` : sql`${col} in ${v}`);
export const runYear = sql`coalesce(to_char(r.reporting_date, 'YYYY'), substring(r.reporting_period from '\d{4}'), '')`;
export function runWhere(f: RunFilter & { ids?: string[]; before?: string }, ref: SQL) {
  const where: SQL[] = [sql`r.deleted_at is null`];
  const not = new Set(f.not ?? []);
  if (f.ids) where.push(sql`r.id in ${f.ids.length ? f.ids : [""]}`);
  if (f.statuses?.length) where.push(inOrNot(sql`r.status::text`, f.statuses, not.has("status")));
  if (f.years?.length) where.push(inOrNot(runYear, f.years, not.has("year")));
  if (f.creators?.length) where.push(inOrNot(sql`r.created_by_user_id`, f.creators, not.has("creator")));
  if (f.q) where.push(sql`(r.name ilike ${`%${f.q}%`} or r.reporting_period ilike ${`%${f.q}%`} or ${ref} ilike ${`%${f.q}%`})`);
  if (f.before) where.push(sql`r.created_at < (select created_at from ecl_runs where id = ${f.before})`);
  return where;
}

/**
 * Runs in the web's `Run` shape, newest first. Totals fall back to Σ loan summaries; deltaVsPrior compares with the
 * previous computed, non-archived run (views._views). `ref` is RUN-0001… by creation order.
 * shortcut: ref is a window row_number (renumbers nothing, but isn't stored); store it in ecl_runs.ref once N1 adds it (SCHEMA_REQUESTS).
 */
export async function runViews(
  tx: Tx,
  tenantId: string,
  f: RunFilter & { ids?: string[]; limit?: number; offset?: number; before?: string } = {},
): Promise<RunViewT[]> {
  const where = runWhere(f, sql`coalesce(r.ref, r.ref_seq)`);
  const list = await rows<ViewRow>(
    tx,
    sql`
    with r as (
      select x.*, 'RUN-' || lpad((row_number() over (order by x.created_at, x.id))::text, 4, '0') as ref_seq
      from ecl_runs x where x.tenant_id = ${tenantId}
    )
    select r.id, coalesce(r.ref, r.ref_seq) as ref, r.name, r.reporting_date::text, r.reporting_period, r.status::text, r.engine_version, r.currency,
      coalesce(r.total_ecl, st.ecl)::text as total_ecl, coalesce(r.total_outstanding, st.exposure)::text as exposure,
      round(coalesce(r.total_ecl, st.ecl) / nullif(coalesce(r.total_outstanding, st.exposure), 0), 6)::text as coverage,
      round((coalesce(r.total_ecl, st.ecl) - pr.total_ecl) / nullif(pr.total_ecl, 0), 6)::text as delta,
      st.stages, coalesce(st.loans, 0)::int as loans,
      (select count(*)::int from ecl_run_exceptions e where e.run_id = r.id and e.tenant_id = r.tenant_id) as exceptions,
      case when jsonb_typeof(r.reconciliation) = 'array' then (select count(*)::int from jsonb_array_elements(r.reconciliation) c where (c->>'passed')::boolean) else 0 end as checks_passed,
      case when jsonb_typeof(r.reconciliation) = 'array' then jsonb_array_length(r.reconciliation) else 0 end as checks_total,
      u.name as by_name, r.created_by_user_id, rv.name as reviewer_name, r.reviewed_by_user_id, r.signed_off_at, r.created_at, r.updated_at,
      r.failure_stage, r.failure_message, r.failure_ref, r.finished_at, r.engine_progress, r.locked_at, r.supersedes_run_id, r.run_warnings,
      (select json_agg(json_build_object('kind', up.kind, 'validationStatus', up.validation_status, 'warningsAccepted', up.warnings_accepted, 'rows', up.row_count))
         from ecl_run_uploads up where up.run_id = r.id and up.tenant_id = r.tenant_id) as uploads,
      exists (select 1 from ecl_validation_jobs j where j.run_id = r.id and j.tenant_id = r.tenant_id and j.status in ('queued','running')) as validating
    from r
    left join users u on u.id = r.created_by_user_id
    left join users rv on rv.id = r.reviewed_by_user_id
    left join lateral (
      select p.total_ecl from ecl_runs p where p.tenant_id = r.tenant_id and p.deleted_at is null and p.created_at < r.created_at
        and p.status in ('complete','needs_review','returned','signed_off') order by p.created_at desc limit 1
    ) pr on true
    left join lateral (
      select sum(s.ecl) as ecl, sum(s.exposure) as exposure, sum(s.n) as loans,
        json_agg(json_build_object('stage', s.stage, 'ecl', s.ecl::text, 'exposure', s.exposure::text, 'loans', s.n, 'share', round(s.exposure / nullif(t.exposure, 0), 6)::text) order by s.stage) as stages
      from (select ${stageNo(sql`l.stage`)} as stage, sum(l.total_ecl) as ecl, sum(l.outstanding) as exposure, count(*)::int as n
            from ecl_loan_summaries l where l.run_id = r.id and l.tenant_id = r.tenant_id group by 1) s,
           (select sum(outstanding) as exposure from ecl_loan_summaries l where l.run_id = r.id and l.tenant_id = r.tenant_id) t
    ) st on true
    where ${sql.join(where, sql` and `)}
    order by r.created_at desc, r.id desc
    limit ${f.limit ?? 500} offset ${f.offset ?? 0}`,
  );
  return list.map(toView);
}

function toView(r: ViewRow): RunViewT {
  const uploads = r.uploads ?? [];
  const ui = uiStatus(r.status, { validating: r.validating, ready: wizardStep(uploads) === 6 });
  const computed = [
    "needs-review",
    "returned",
    "signed-off",
    "archived",
  ].includes(ui);
  const byStage = new Map((r.stages ?? []).map((s) => [s.stage, s]));
  // EC 12 (service._register_upload): very large inputs may exceed the 30 minute compute budget.
  const big = uploads.filter((u) => (u.rows ?? 0) > 1_000_000).map((u) => `EC 12: Upload '${u.kind}' contains ${u.rows!.toLocaleString("en-US")} rows. Compute time may exceed the 30 minute budget. Consider splitting the dataset into batches before running.`);
  const step = ["draft", "validating", "ready", "failed"].includes(ui)
    ? ui === "failed" && uploads.length
      ? 6
      : wizardStep(uploads)
    : undefined;
  return {
    id: r.id,
    ref: r.ref,
    name: r.name,
    reportingDate: r.reporting_date ?? r.reporting_period ?? "",
    status: ui,
    dbStatus: r.status,
    engine: `v${r.engine_version.replace(/^v/, "")}`,
    currency: r.currency,
    totalEcl: r.total_ecl,
    exposure: r.exposure,
    coverage: r.coverage,
    deltaVsPrior: computed ? r.delta : null,
    stages: [1, 2, 3].map((s) => {
      const x = byStage.get(s);
      return {
        stage: s,
        ecl: x?.ecl ?? "0",
        exposure: x?.exposure ?? "0",
        share: x?.share ?? "0",
        loans: x?.loans ?? 0,
      };
    }),
    loans: r.loans,
    exceptions: r.exceptions,
    checksPassed: r.checks_passed,
    checksTotal: r.checks_total,
    createdBy: r.by_name ?? "",
    createdById: r.created_by_user_id,
    reviewer: r.reviewer_name,
    reviewerId: r.reviewed_by_user_id,
    signedOffAt: iso(r.signed_off_at),
    createdAt: iso(r.created_at)!,
    updatedAt: iso(r.updated_at)!,
    ...(step !== undefined && { step, stepLabel: STEP_LABEL[step] }),
    failure: r.failure_message
      ? {
          stage: r.failure_stage,
          message: r.failure_message,
          ref: r.failure_ref,
          at: iso(r.finished_at),
          affectedLoans: uploads.find((x) => x.kind.toUpperCase() === "EAD")?.rows ?? null,
        }
      : null,
    progress: r.engine_progress ?? null,
    locked: r.locked_at !== null,
    supersedes: r.supersedes_run_id,
    sample: r.reporting_period === SAMPLE_PERIOD,
    warnings: [...(Array.isArray(r.run_warnings) ? (r.run_warnings as string[]) : []), ...big],
  };
}

export async function runView(tx: Tx, tenantId: string, id: string) {
  const [v] = await runViews(tx, tenantId, { ids: [id] });
  if (!v) throw notFound("Run");
  return v;
}

/** Most recent computed run before `run` (prior period for movement/compare defaults). */
export async function priorRunId(tx: Tx, tenantId: string, runId: string) {
  const [p] = await rows<{ id: string }>(
    tx,
    sql`
    select p.id from ecl_runs p, ecl_runs r where r.id = ${runId} and r.tenant_id = ${tenantId} and p.tenant_id = r.tenant_id
      and p.deleted_at is null and p.created_at < r.created_at and p.status in ('complete','needs_review','returned','signed_off')
    order by p.created_at desc limit 1`,
  );
  return p?.id ?? null;
}

export type WsUser = SessionUser & { tenantId: string };
/** Caller with an active workspace (tenantId always from the token, never the body). */
export function ws(u: SessionUser | null): WsUser {
  if (!u?.tenantId) throw new AppError(403, "no_workspace", "Select a workspace first.");
  return u as WsUser;
}
