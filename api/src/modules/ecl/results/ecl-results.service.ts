import { Injectable } from "@nestjs/common";
import { asc, eq, isNull, sql, type SQL } from "drizzle-orm";
import type { z } from "zod";
import type { Tx } from "@/core/db/db";
import { decodeCursor, page } from "@/core/db/pagination";
import { tenantScoped } from "@/core/db/tenant";
import { TxService } from "@/core/db/tx";
import { AppError, notFound } from "@/core/http/errors";
import {
  eclCollateralTypes,
  eclOutputArtifacts,
  eclRunUploads,
  eclThresholds,
} from "@/db/schema";
import { ARTIFACT_FILENAMES, THRESHOLDS } from "@/domain/ecl";
import {
  getRun,
  priorRunId,
  rows,
  runView,
  runViews,
  stageNo,
  type WsUser,
} from "../shared";
import type { ExceptionsQuery, LoansQuery } from "./ecl-results.dto";

const COMPUTED = sql`('complete','needs_review','returned','signed_off','archived')`;
const SIZE_BUCKETS: [number, number | null, string][] = [
  [0, 10_000, "< 10k"],
  [10_000, 50_000, "10k to 50k"],
  [50_000, 250_000, "50k to 250k"],
  [250_000, 1_000_000, "250k to 1M"],
  [1_000_000, null, "> 1M"],
];
const initials = (n: string | null) =>
  (n ?? "Komputy")
    .split(/\s+/)
    .slice(0, 2)
    .map((w) => w[0] ?? "")
    .join("")
    .toUpperCase();
const AUDIT_LABEL: Record<string, string> = {
  "ecl.run.create": "Created the run",
  "ecl.run.update": "Updated run settings",
  "ecl.run.upload": "Uploaded",
  "ecl.run.upload_delete": "Removed an input",
  "ecl.run.accept_warnings": "Accepted",
  "ecl.run.compute": "Started compute",
  "ecl.run.computed": "Compute finished",
  "ecl.run.failed": "Compute failed",
  "ecl.run.submit": "Submitted for sign off",
  "ecl.run.resubmit": "Resubmitted",
  "ecl.run.return": "Returned",
  "ecl.run.sign_off": "Signed off",
  "ecl.run.archive": "Archived",
  "ecl.run.rerun": "Created as a rerun",
  "ecl.run.delete": "Deleted",
  "ecl.report.generate": "Generated a report",
  "ecl.run.bundle": "Built the run bundle",
};

/** Read models over the result tables (engine results/service.py + runs/views.py), paged and filtered in SQL. */
@Injectable()
export class EclResultsService {
  constructor(private readonly tx: TxService) {}

  dashboard(u: WsUser) {
    return this.tx.run(async (tx) => {
      const [pick] = await rows<{ id: string }>(
        tx,
        sql`
        select id from ecl_runs where tenant_id = ${u.tenantId} and deleted_at is null and status in ('signed_off','needs_review','returned','complete')
        order by (status = 'signed_off') desc, reporting_date desc nulls last, created_at desc limit 1`,
      );
      const [c] = await rows<{
        needs_review: number;
        failed: number;
        in_progress: number;
      }>(
        tx,
        sql`
        select count(*) filter (where status in ('needs_review','complete'))::int as needs_review, count(*) filter (where status = 'failed')::int as failed,
          count(*) filter (where status in ('draft','validating','validated','needs_fixing','computing','queued','pd_running','lgd_running','ead_running'))::int as in_progress
        from ecl_runs where tenant_id = ${u.tenantId} and deleted_at is null`,
      );
      const counts = {
        needsReview: c.needs_review,
        failed: c.failed,
        inProgress: c.in_progress,
      };
      const trend = await this.trendIn(tx, u.tenantId);
      if (!pick)
        return {
          latest: null,
          prior: null,
          segments: [],
          trend,
          movement: [],
          pdMatrix: null,
          counts,
        };
      const prior = await priorRunId(tx, u.tenantId, pick.id);
      return {
        latest: await runView(tx, u.tenantId, pick.id),
        prior: prior ? await runView(tx, u.tenantId, prior) : null,
        segments: await this.segmentsIn(tx, u.tenantId, pick.id, prior),
        trend,
        movement: prior
          ? (await this.compareIn(tx, u.tenantId, prior, pick.id)).movement
          : [],
        pdMatrix: await this.pdMatrixIn(tx, u.tenantId, pick.id, undefined, 1),
        counts,
      };
    });
  }

  summary(u: WsUser, id: string) {
    return this.tx.run(async (tx) => {
      const run = await getRun(tx, u.tenantId, id);
      const prior = await priorRunId(tx, u.tenantId, id);
      return {
        ...(await runView(tx, u.tenantId, id)),
        segments: await this.segmentsIn(tx, u.tenantId, id, prior),
        reconciliation: run.reconciliation ?? [],
        priorRunId: prior,
      };
    });
  }

  segments(u: WsUser, id: string) {
    return this.tx.run(async (tx) => {
      await getRun(tx, u.tenantId, id);
      return this.segmentsIn(
        tx,
        u.tenantId,
        id,
        await priorRunId(tx, u.tenantId, id),
      );
    });
  }

  private segmentsIn(
    tx: Tx,
    tenantId: string,
    runId: string,
    prior: string | null,
  ) {
    return rows<{
      segment: string;
      loans: number;
      exposure: string;
      ecl: string;
      coverage: string | null;
      delta: string | null;
      stages: string[];
    }>(
      tx,
      sql`
      with s as (
        select segment, count(*)::int as loans, sum(outstanding) as exposure, sum(total_ecl) as ecl,
          coalesce(sum(total_ecl) filter (where ${stageNo(sql`stage`)} = 1), 0) as s1, coalesce(sum(total_ecl) filter (where ${stageNo(sql`stage`)} = 2), 0) as s2,
          coalesce(sum(total_ecl) filter (where ${stageNo(sql`stage`)} = 3), 0) as s3
        from ecl_loan_summaries where run_id = ${runId} and tenant_id = ${tenantId} group by segment),
      p as (select segment, sum(total_ecl) as ecl from ecl_loan_summaries where run_id = ${prior ?? ""} and tenant_id = ${tenantId} group by segment)
      select s.segment, s.loans, s.exposure::text, s.ecl::text, round(s.ecl / nullif(s.exposure, 0), 6)::text as coverage,
        round((s.ecl - p.ecl) / nullif(p.ecl, 0), 6)::text as delta, array[s.s1::text, s.s2::text, s.s3::text] as stages
      from s left join p on p.segment = s.segment order by s.ecl desc`,
    );
  }

  /** Loan results, keyset-paged by loan id (or ECL desc); PD = lifetime Σ marginal PD (≤ 1), LGD = mean, EAD = peak. */
  loans(u: WsUser, id: string, q: z.infer<typeof LoansQuery>) {
    return this.tx.run(async (tx) => {
      await getRun(tx, u.tenantId, id);
      const w: SQL[] = [
        sql`s.run_id = ${id}`,
        sql`s.tenant_id = ${u.tenantId}`,
      ];
      if (q.segment) w.push(sql`s.segment = ${q.segment}`);
      if (q.stage) w.push(sql`${stageNo(sql`s.stage`)} = ${q.stage}`);
      if (q.q)
        w.push(
          sql`(s.loan_id ilike ${`%${q.q}%`} or s.customer_id ilike ${`%${q.q}%`})`,
        );
      if (q.minEcl) w.push(sql`s.total_ecl >= ${q.minEcl}::numeric`);
      if (q.capped) w.push(sql`s.ecl_capped = ${q.capped === "true"}`);
      const [{ n }] = await rows<{ n: number }>(
        tx,
        sql`select count(*)::int as n from ecl_loan_summaries s where ${sql.join(w, sql` and `)}`,
      );
      const cur = decodeCursor(q.cursor);
      const keyset = [...w];
      if (cur)
        keyset.push(
          q.sort === "ecl"
            ? sql`(s.total_ecl, s.loan_id) < (${String(cur[0])}::numeric, ${String(cur[1])})`
            : sql`s.loan_id > ${String(cur[0])}`,
        );
      const list = await rows<{
        id: string;
        customer: string;
        segment: string;
        stage: number;
        outstanding: string;
        ead: string;
        pd: string;
        lgd: string;
        ecl: string;
        capped: boolean;
      }>(
        tx,
        sql`
        select s.loan_id as id, s.customer_id as customer, s.segment, coalesce(${stageNo(sql`s.stage`)}, 0) as stage, s.outstanding::text,
          coalesce(r.ead, s.outstanding)::text as ead, least(1, coalesce(r.pd, 0))::text as pd, coalesce(r.lgd, 0)::text as lgd, s.total_ecl::text as ecl, s.ecl_capped as capped
        from (select * from ecl_loan_summaries s where ${sql.join(keyset, sql` and `)}
              order by ${q.sort === "ecl" ? sql`s.total_ecl desc, s.loan_id desc` : sql`s.loan_id`} limit ${q.limit + 1}) s
        left join lateral (select sum(e.marginal_pd) as pd, round(avg(e.lgd), 8) as lgd, max(e.bal_after_missed) as ead
                           from ecl_ead_results e where e.run_id = s.run_id and e.tenant_id = s.tenant_id and e.loan_id = s.loan_id) r on true
        order by ${q.sort === "ecl" ? sql`s.total_ecl desc, s.loan_id desc` : sql`s.loan_id`}`,
      );
      const p = page(list, q.limit, (r) =>
        q.sort === "ecl" ? [r.ecl, r.id] : [r.id],
      );
      return { rows: p.items, next: p.nextCursor, total: n };
    });
  }

  /** One loan: summary, collateral, and the month-by-month schedule whose discounted losses sum to its ECL. */
  loan(u: WsUser, id: string, loanId: string) {
    return this.tx.run(async (tx) => {
      const [s] = await rows<Record<string, string | boolean | number | null>>(
        tx,
        sql`
        select s.loan_id as id, s.customer_id as customer, s.segment, coalesce(${stageNo(sql`s.stage`)}, 0) as stage, s.reporting_date::text as "reportingDate",
          s.outstanding::text, s.ecl_before_cap::text as "eclBeforeCap", s.total_ecl::text as ecl, s.ecl_capped as capped,
          s.discounted_collateral::text as "discountedCollateral", l.eir::text as eir
        from ecl_loan_summaries s left join ecl_lgd_results l on l.run_id = s.run_id and l.tenant_id = s.tenant_id and l.loan_id = s.loan_id
        where s.run_id = ${id} and s.tenant_id = ${u.tenantId} and s.loan_id = ${loanId} limit 1`,
      );
      if (!s)
        throw new AppError(
          404,
          "loan_not_found",
          "That loan isn't in this run.",
        );
      const schedule = await rows<{
        month: string;
        sinceOrigination: number;
        balance: string;
        ead: string;
        pd: string;
        lgd: string;
        loss: string;
        discounted: string;
        treatment: string | null;
        pd_rule: string | null;
      }>(
        tx,
        sql`
        select to_char(snapshot_date, 'YYYY-MM') as month, period_since_orig as "sinceOrigination", bal_after_repayment::text as balance,
          bal_after_missed::text as ead, coalesce(marginal_pd, 0)::text as pd, lgd::text, credit_loss::text as loss, discounted_ecl::text as discounted, treatment, pd_rule
        from ecl_ead_results where run_id = ${id} and tenant_id = ${u.tenantId} and loan_id = ${loanId} order by snapshot_date`,
      );
      return {
        ...s,
        treatment: schedule[0]?.treatment ?? null,
        pdRule: schedule[0]?.pd_rule ?? null,
        schedule: schedule.map(({ treatment: _t, pd_rule: _p, ...r }) => r),
      };
    });
  }

  /** Exceptions register, keyset by seq; ECL-cap rows carry the cap adjustment (total − before cap). */
  exceptions(u: WsUser, id: string, q: z.infer<typeof ExceptionsQuery>) {
    return this.tx.run(async (tx) => {
      await getRun(tx, u.tenantId, id);
      const w: SQL[] = [
        sql`e.run_id = ${id}`,
        sql`e.tenant_id = ${u.tenantId}`,
      ];
      if (q.category) w.push(sql`e.category ilike ${q.category}`);
      if (q.dataset) w.push(sql`e.dataset ilike ${q.dataset}`);
      if (q.q)
        w.push(
          sql`(e.loan_id ilike ${`%${q.q}%`} or e.customer_id ilike ${`%${q.q}%`} or e.issue ilike ${`%${q.q}%`})`,
        );
      const counts = await rows<{ category: string; n: number }>(
        tx,
        sql`select category, count(*)::int as n from ecl_run_exceptions e where e.run_id = ${id} and e.tenant_id = ${u.tenantId} group by 1`,
      );
      const [{ n }] = await rows<{ n: number }>(
        tx,
        sql`select count(*)::int as n from ecl_run_exceptions e where ${sql.join(w, sql` and `)}`,
      );
      const cur = decodeCursor(q.cursor);
      const list = await rows<{
        seq: number;
        id: string;
        category: string;
        dataset: string;
        loan: string;
        customer: string;
        rule: string;
        detail: string;
        impact: string;
        value: string;
        amount: string;
      }>(
        tx,
        sql`
        select e.seq, e.seq::text as id, e.category, e.dataset, e.loan_id as loan, e.customer_id as customer, coalesce(nullif(e.field, ''), e.category) as rule,
          e.issue as detail, e.action as impact, e.value,
          (case when e.category ilike 'ecl cap' then coalesce((select s.total_ecl - s.ecl_before_cap from ecl_loan_summaries s
             where s.run_id = e.run_id and s.tenant_id = e.tenant_id and s.loan_id = e.loan_id limit 1), 0) else 0 end)::text as amount
        from ecl_run_exceptions e where ${sql.join(cur ? [...w, sql`e.seq > ${Number(cur[0])}`] : w, sql` and `)} order by e.seq limit ${q.limit + 1}`,
      );
      const p = page(list, q.limit, (r) => [r.seq]);
      return {
        rows: p.items.map(({ seq: _s, ...r }) => r),
        next: p.nextCursor,
        total: n,
        counts: Object.fromEntries(counts.map((c) => [c.category, c.n])),
      };
    });
  }

  reconciliation(u: WsUser, id: string) {
    return this.tx.run(
      async (tx) => (await getRun(tx, u.tenantId, id)).reconciliation ?? [],
    );
  }

  inputs(u: WsUser, id: string) {
    return this.tx.run(async (tx) => {
      await getRun(tx, u.tenantId, id);
      const ups = await tenantScoped(tx, eclRunUploads, u.tenantId)
        .select(eq(eclRunUploads.runId, id))
        .orderBy(asc(eclRunUploads.kind), asc(eclRunUploads.createdAt));
      return ups.map((x) => ({
        id: x.id,
        kind: x.kind,
        filename: x.originalFilename,
        sha256: x.sha256,
        size: x.fileSizeBytes,
        rows: x.rowCount,
        sheets: x.sheetCount,
        status: x.validationStatus,
        warningsAccepted: x.warningsAccepted,
        at: x.createdAt.toISOString(),
      }));
    });
  }

  outputs(u: WsUser, id: string) {
    return this.tx.run(async (tx) => {
      await getRun(tx, u.tenantId, id);
      const list = await tenantScoped(tx, eclOutputArtifacts, u.tenantId)
        .select(eq(eclOutputArtifacts.runId, id))
        .orderBy(asc(eclOutputArtifacts.createdAt));
      return list.map((a) => ({
        id: a.id,
        kind: a.kind,
        filename:
          ARTIFACT_FILENAMES[a.kind] ??
          a.storagePath.split("/").pop() ??
          `${a.kind}.xlsx`,
        sha256: a.sha256,
        size: a.fileSizeBytes,
        at: a.createdAt.toISOString(),
      }));
    });
  }

  /**
   * Settings the figures were produced with. shortcut: thresholds/collateral are the workspace's current values, not a
   * snapshot at compute time; snapshot into ecl_runs (e.g. settings jsonb) if a reviewer needs historic values.
   */
  methodology(u: WsUser, id: string) {
    return this.tx.run(async (tx) => {
      const run = await getRun(tx, u.tenantId, id);
      const [t] = await tenantScoped(tx, eclThresholds, u.tenantId).select(
        isNull(eclThresholds.deletedAt),
      );
      const coll = await tenantScoped(tx, eclCollateralTypes, u.tenantId)
        .select(isNull(eclCollateralTypes.deletedAt))
        .orderBy(asc(eclCollateralTypes.name));
      const segs = await rows<{ segment: string }>(
        tx,
        sql`select distinct segment from ecl_loan_summaries where run_id = ${id} and tenant_id = ${u.tenantId} order by 1`,
      );
      const v = run.engineVersion.replace(/^v/, "");
      const [rel] = await rows<{ releaseDate: string | null }>(
        tx,
        sql`select release_date::text as "releaseDate" from engine_versions where service = 'ecl' and version in (${v}, ${`v${v}`}) limit 1`,
      );
      return {
        engine: `v${v}`,
        releaseDate: rel?.releaseDate ?? null,
        reportingDate: run.reportingDate,
        currency: run.currency,
        combinePdFiles: run.combinePdFiles,
        inputHashes: run.inputHashes ?? {},
        thresholds: THRESHOLDS.map((d) => ({
          id: d.id,
          key: d.key,
          label: d.label,
          value: t ? String(t[d.key]) : d.def,
        })),
        collateral: coll.map((c) => ({
          name: c.name,
          haircut: c.haircut,
          timeToRealize: c.timeToRealize,
        })),
        segments: segs.map((s) => s.segment),
        stages: [
          { stage: 1, horizon: "12 months", pdRule: "Segment term structure" },
          { stage: 2, horizon: "Lifetime", pdRule: "Segment term structure" },
          { stage: 3, horizon: "Lifetime", pdRule: "PD = 1 (credit impaired)" },
        ],
      };
    });
  }

  audit(u: WsUser, id: string) {
    return this.tx.run(async (tx) => {
      await getRun(tx, u.tenantId, id);
      const list = await rows<{
        at: Date;
        actor: string | null;
        action: string;
        details: {
          after?: {
            description?: string;
            comment?: string;
            filename?: string;
            kind?: string;
          };
        } | null;
      }>(
        tx,
        sql`
        select a.created_at as at, u.name as actor, a.action, a.details from audit_logs a left join users u on u.id = a.actor_id
        where a.tenant_id = ${u.tenantId} and a.resource_id = ${id} and a.resource_type like 'ecl.%' order by a.created_at, a.chain_seq`,
      );
      return list.map((a) => {
        const d = a.details?.after ?? {};
        const label =
          AUDIT_LABEL[a.action] ??
          a.action.replace(/^ecl\./, "").replace(/[._]/g, " ");
        return {
          at: new Date(a.at).toISOString(),
          actor: a.actor ?? "System",
          initials: a.actor ? initials(a.actor) : "SY",
          action: [
            label,
            d.filename && a.action === "ecl.run.upload"
              ? d.filename
              : d.kind && a.action === "ecl.run.accept_warnings"
                ? d.kind
                : null,
            d.comment ? `“${d.comment}”` : null,
          ]
            .filter(Boolean)
            .join(" "),
          object: d.description ?? d.kind ?? id,
          service: "ECL",
        };
      });
    });
  }

  /** Portfolio / segment drill-down: top loans by ECL, ECL by loan size, stage split, cure rate and mean LGD. */
  explorer(u: WsUser, id: string, segment: string | undefined, top: number) {
    return this.tx.run(async (tx) => {
      await getRun(tx, u.tenantId, id);
      const w = sql`s.run_id = ${id} and s.tenant_id = ${u.tenantId} ${segment ? sql`and s.segment = ${segment}` : sql``}`;
      const stages = await rows<{
        stage: number;
        ecl: string;
        exposure: string;
        n: number;
      }>(
        tx,
        sql`
        select coalesce(${stageNo(sql`s.stage`)}, 0) as stage, sum(s.total_ecl)::text as ecl, sum(s.outstanding)::text as exposure, count(*)::int as n
        from ecl_loan_summaries s where ${w} group by 1`,
      );
      const [tot] = await rows<{ ecl: string; exposure: string; n: number }>(
        tx,
        sql`
        select coalesce(sum(s.total_ecl), 0)::text as ecl, coalesce(sum(s.outstanding), 0)::text as exposure, count(*)::int as n from ecl_loan_summaries s where ${w}`,
      );
      const bucket = sql.join(
        SIZE_BUCKETS.map(
          ([lo, hi, label]) =>
            sql`when s.outstanding >= ${lo} ${hi ? sql`and s.outstanding < ${hi}` : sql``} then ${label}`,
        ),
        sql` `,
      );
      const sizes = await rows<{ bucket: string; ecl: string }>(
        tx,
        sql`select case ${bucket} end as bucket, sum(s.total_ecl)::text as ecl from ecl_loan_summaries s where ${w} group by 1`,
      );
      const topRows = await rows<{
        id: string;
        customer: string;
        segment: string;
        stage: number;
        outstanding: string;
        ecl: string;
        capped: boolean;
      }>(
        tx,
        sql`
        select s.loan_id as id, s.customer_id as customer, s.segment, coalesce(${stageNo(sql`s.stage`)}, 0) as stage, s.outstanding::text, s.total_ecl::text as ecl, s.ecl_capped as capped
        from ecl_loan_summaries s where ${w} order by s.total_ecl desc limit ${top}`,
      );
      const [st] = await rows<{ cure: string | null; lgd: string | null }>(
        tx,
        sql`
        select round(avg(cure_rate), 6)::text as cure, round(avg(lgd), 6)::text as lgd from ecl_ead_results
        where run_id = ${id} and tenant_id = ${u.tenantId} ${segment ? sql`and segment = ${segment}` : sql``}`,
      );
      const [shares] = await rows<{ shares: Record<string, string> | null }>(
        tx,
        sql`
        select json_object_agg(stage, round(exposure / nullif(${tot.exposure}::numeric, 0), 6)::text) as shares
        from (select coalesce(${stageNo(sql`s.stage`)}, 0) as stage, sum(s.outstanding) as exposure from ecl_loan_summaries s where ${w} group by 1) x`,
      );
      const by = new Map(stages.map((s) => [s.stage, s]));
      return {
        loans: tot.n,
        ecl: tot.ecl,
        exposure: tot.exposure,
        cureRate: st?.cure ?? null,
        avgLgd: st?.lgd ?? null,
        stages: [1, 2, 3].map((k) => ({
          stage: k,
          ecl: by.get(k)?.ecl ?? "0",
          exposure: by.get(k)?.exposure ?? "0",
          share: shares?.shares?.[k] ?? "0",
        })),
        sizes: SIZE_BUCKETS.map(([, , label]) => ({
          bucket: label,
          ecl: sizes.find((s) => s.bucket === label)?.ecl ?? "0",
        })),
        top: topRows,
      };
    });
  }

  compare(u: WsUser, a: string, b: string) {
    return this.tx.run(async (tx) => {
      await getRun(tx, u.tenantId, a);
      await getRun(tx, u.tenantId, b);
      return this.compareIn(tx, u.tenantId, a, b);
    });
  }

  movement(u: WsUser, id: string) {
    return this.tx.run(async (tx) => {
      await getRun(tx, u.tenantId, id);
      const prior = await priorRunId(tx, u.tenantId, id);
      return prior
        ? (await this.compareIn(tx, u.tenantId, prior, id)).movement
        : [];
    });
  }

  /**
   * Run A → run B, loan by loan (views.compare). The steps tie exactly:
   * opening + new − derecognised + stage transfers + remeasurement = closing (every loan is in exactly one bucket).
   */
  private async compareIn(tx: Tx, tenantId: string, a: string, b: string) {
    const j = sql`
      with x as (select loan_id, segment, ${stageNo(sql`stage`)} as st, total_ecl from ecl_loan_summaries where run_id = ${a} and tenant_id = ${tenantId}),
           y as (select loan_id, segment, ${stageNo(sql`stage`)} as st, total_ecl from ecl_loan_summaries where run_id = ${b} and tenant_id = ${tenantId}),
           j as (select x.st as sa, y.st as sb, coalesce(y.segment, x.segment) as seg, coalesce(x.total_ecl, 0) as ea, coalesce(y.total_ecl, 0) as eb
                 from x full outer join y on x.loan_id = y.loan_id)`;
    const [m] = await rows<
      Record<
        "opening" | "new" | "gone" | "transfer" | "remeasure" | "closing",
        string
      >
    >(
      tx,
      sql`${j}
      select coalesce(sum(ea), 0)::text as opening, coalesce(sum(eb) filter (where sa is null), 0)::text as new,
        coalesce(-sum(ea) filter (where sb is null), 0)::text as gone,
        coalesce(sum(eb - ea) filter (where sa is not null and sb is not null and sa <> sb), 0)::text as transfer,
        coalesce(sum(eb - ea) filter (where sa is not null and sb is not null and sa = sb), 0)::text as remeasure,
        coalesce(sum(eb), 0)::text as closing from j`,
    );
    const mig = await rows<{ sa: number; sb: number; n: number }>(
      tx,
      sql`${j} select sa, sb, count(*)::int as n from j where sa between 1 and 3 and sb between 1 and 3 group by 1, 2`,
    );
    const segments = await rows<{
      segment: string;
      a: string;
      b: string;
      delta: string | null;
    }>(
      tx,
      sql`${j}
      select seg as segment, sum(ea)::text as a, sum(eb)::text as b, round((sum(eb) - sum(ea)) / nullif(sum(ea), 0), 6)::text as delta from j group by seg order by sum(eb) desc`,
    );
    const migration = [0, 1, 2].map((i) =>
      [0, 1, 2].map(
        (k) => mig.find((r) => r.sa === i + 1 && r.sb === k + 1)?.n ?? 0,
      ),
    );
    return {
      a,
      b,
      migration,
      segments,
      movement: [
        { label: "Opening", value: m.opening, kind: "total" as const },
        { label: "New loans", value: m.new },
        { label: "Derecognised", value: m.gone },
        { label: "Stage transfers", value: m.transfer },
        { label: "Remeasurement", value: m.remeasure },
        { label: "Closing", value: m.closing, kind: "total" as const },
      ],
    };
  }

  pdMatrix(u: WsUser, id: string, segment: string | undefined, month: number) {
    return this.tx.run(async (tx) => {
      await getRun(tx, u.tenantId, id);
      const m = await this.pdMatrixIn(tx, u.tenantId, id, segment, month);
      if (!m) throw notFound("PD matrix");
      return m;
    });
  }

  /** Transition matrix for one segment and projection month; Offbooks = 1 − Σ stage probabilities. */
  private async pdMatrixIn(
    tx: Tx,
    tenantId: string,
    runId: string,
    segment: string | undefined,
    month: number,
  ) {
    const segs = (
      await rows<{ segment: string }>(
        tx,
        sql`select distinct segment from ecl_pd_results where run_id = ${runId} and tenant_id = ${tenantId} order by 1`,
      )
    ).map((s) => s.segment);
    const seg = segment ?? segs[0];
    if (!seg) return null;
    const list = await rows<{
      transition: string;
      s1: string;
      s2: string;
      s3: string;
      off: string;
      cure: string;
    }>(
      tx,
      sql`
      select transition, s1_prob::text as s1, s2_prob::text as s2, s3_prob::text as s3, greatest(0, 1 - s1_prob - s2_prob - s3_prob)::text as off, cure_rate::text as cure
      from ecl_pd_results where run_id = ${runId} and tenant_id = ${tenantId} and segment = ${seg} and month = ${month} order by transition`,
    );
    return {
      segment: seg,
      segments: segs,
      month,
      rows: list.map((r) => r.transition),
      cols: ["S1", "S2", "S3", "Offbooks"],
      values: list.map((r) => [r.s1, r.s2, r.s3, r.off]),
      cureRate: list[0]?.cure ?? null,
    };
  }

  trend(u: WsUser) {
    return this.tx.run((tx) => this.trendIn(tx, u.tenantId));
  }

  /** ECL by stage per reporting month (last 12): the signed-off run of the month, else its latest computed run. */
  private trendIn(tx: Tx, tenantId: string) {
    return rows<{
      runId: string;
      month: string;
      reportingDate: string;
      s1: string;
      s2: string;
      s3: string;
      total: string;
    }>(
      tx,
      sql`
      with pick as (
        select distinct on (date_trunc('month', reporting_date)) id, reporting_date from ecl_runs
        where tenant_id = ${tenantId} and deleted_at is null and reporting_date is not null and status in ${COMPUTED}
        order by date_trunc('month', reporting_date), (status in ('signed_off','archived')) desc, created_at desc),
      last as (select * from pick order by reporting_date desc limit 12)
      select p.id as "runId", to_char(p.reporting_date, 'Mon') as month, p.reporting_date::text as "reportingDate",
        coalesce(sum(l.total_ecl) filter (where ${stageNo(sql`l.stage`)} = 1), 0)::text as s1,
        coalesce(sum(l.total_ecl) filter (where ${stageNo(sql`l.stage`)} = 2), 0)::text as s2,
        coalesce(sum(l.total_ecl) filter (where ${stageNo(sql`l.stage`)} = 3), 0)::text as s3, coalesce(sum(l.total_ecl), 0)::text as total
      from last p left join ecl_loan_summaries l on l.run_id = p.id and l.tenant_id = ${tenantId}
      group by p.id, p.reporting_date order by p.reporting_date`,
    );
  }

  /** Runs list helper for pickers (computed only). */
  computedRuns(u: WsUser) {
    return this.tx.run((tx) =>
      runViews(tx, u.tenantId, {
        statuses: [
          "complete",
          "needs_review",
          "returned",
          "signed_off",
          "archived",
        ],
      }),
    );
  }
}
