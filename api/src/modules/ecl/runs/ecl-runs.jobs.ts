import { Injectable } from "@nestjs/common";
import { sql } from "drizzle-orm";
import { AuditService } from "@/core/db/audit";
import { TxService } from "@/core/db/tx";
import { Cron } from "@/core/queue/queues";

/** nest-worker crons for ecl/runs (owner: N2). Python jobs are NOT here: they're enqueued via OutboxService. */
@Injectable()
export class EclRunsJobs {
  constructor(private readonly tx: TxService, private readonly audit: AuditService) {}

  /**
   * Runs stuck with no live job → failed (compute) or back to draft (validation), so the user can retry.
   * shortcut: "no live job" = no update for 60 min (compute) / 30 min (validation job); check BullMQ job state if false positives appear.
   */
  @Cron("ecl.reconcile_stuck_runs", "*/10 * * * *")
  async reconcileStuck() {
    await this.tx.runAsSystem(async (tx) => {
      await tx.execute(sql`
        update ecl_validation_jobs set status = 'error', error = '{"code":"ABANDONED","detail":"Validation was interrupted.","status":500}'::jsonb, updated_at = now()
        where status in ('queued','running') and updated_at < now() - interval '30 minutes'`);
      await tx.execute(sql`
        update ecl_runs r set status = 'draft', updated_at = now()
        where r.status = 'validating' and r.deleted_at is null and r.updated_at < now() - interval '30 minutes'
          and not exists (select 1 from ecl_validation_jobs j where j.run_id = r.id and j.status in ('queued','running'))`);
      await tx.execute(sql`
        update ecl_runs set status = 'failed', failure_stage = 'compute', failure_ref = 'stuck',
          failure_message = 'The calculation stopped responding. Start compute again.', finished_at = now(), updated_at = now()
        where status in ('computing','queued','pd_running','lgd_running','ead_running') and deleted_at is null and updated_at < now() - interval '60 minutes'`);
    });
  }

  /**
   * Python doesn't write audit_logs: record "compute finished / failed" once per finish (finished_at newer than the last such row).
   * shortcut: polled each minute; move to a consumer of the worker's ecl.run.computed/failed event if the minute lag matters.
   */
  @Cron("ecl.audit_finished_runs", "* * * * *")
  async auditFinished() {
    await this.tx.runAsSystem(async (tx) => {
      const done = (await tx.execute(sql`
        select r.id, r.tenant_id, r.status::text as status, r.name, r.failure_stage, r.failure_message, r.total_ecl::text as total_ecl,
          case when jsonb_typeof(r.reconciliation) = 'array' then (select count(*)::int from jsonb_array_elements(r.reconciliation) c where (c->>'passed')::boolean) end as passed,
          case when jsonb_typeof(r.reconciliation) = 'array' then jsonb_array_length(r.reconciliation) end as checks
        from ecl_runs r
        where r.finished_at > now() - interval '1 day' and r.status in ('needs_review','failed')
          and not exists (select 1 from audit_logs a where a.resource_id = r.id and a.action in ('ecl.run.computed','ecl.run.failed') and a.created_at >= r.finished_at)
        limit 200`)) as unknown as { id: string; tenant_id: string; status: string; name: string; failure_stage: string | null; failure_message: string | null; total_ecl: string | null; passed: number | null; checks: number | null }[];
      for (const r of done) {
        const ok = r.status === "needs_review";
        await this.audit.record(tx, {
          tenantId: r.tenant_id, action: ok ? "ecl.run.computed" : "ecl.run.failed", entity: "ecl.run", entityId: r.id,
          after: ok
            ? { totalEcl: r.total_ecl, description: r.checks ? `${r.passed}/${r.checks} reconciliation` : r.name }
            : { stage: r.failure_stage, message: r.failure_message, description: r.failure_message ?? "Compute failed" },
        });
      }
    });
  }
}
