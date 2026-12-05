import { Injectable } from "@nestjs/common";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { decodeCursor, page } from "@/core/db/pagination";
import type { z } from "zod";
import { AuditService } from "@/core/db/audit";
import { OutboxService } from "@/core/db/outbox";
import { tenantScoped } from "@/core/db/tenant";
import { TxService } from "@/core/db/tx";
import { AppError, notFound } from "@/core/http/errors";
import { QueueService } from "@/core/queue/queues";
import { StorageService } from "@/core/storage/storage.service";
import { eclExports, eclOutputArtifacts, files } from "@/db/schema";
import { ARTIFACT_FILENAMES, COMPUTED, REPORT_KINDS } from "@/domain/ecl";
import { getRun, rows, type WsUser } from "../shared";
import type { GenerateReport } from "./ecl-reports.dto";

const PURPOSES = ["ecl-report", "ecl-bundle"];
const TWO_RUNS = new Set<string>(REPORT_KINDS.filter((k) => k.twoRuns).map((k) => k.id));
const PRE_COMPUTE = new Set(["pd_calcs", "ecl_preview"]); // built from validated inputs, before compute
const ttl = () => new Date(Date.now() + 300_000).toISOString();

/** Report exports and downloads (engine runs/reports.py, results.get_presigned_download/build_workbooks_bundle). */
@Injectable()
export class EclReportsService {
  constructor(private readonly tx: TxService, private readonly outbox: OutboxService, private readonly audit: AuditService, private readonly storage: StorageService, private readonly queues: QueueService) {}

  kinds() { return REPORT_KINDS.map((k) => ({ ...k, formats: [...k.formats], format: k.formats[0] })); }

  generate(u: WsUser, id: string, b: z.infer<typeof GenerateReport>) {
    return this.tx.run(async (tx) => {
      const run = await getRun(tx, u.tenantId, id);
      if (!PRE_COMPUTE.has(b.kind) && !COMPUTED.has(run.status)) throw new AppError(409, "run_not_ready", "Reports are available once the run is computed.");
      if (TWO_RUNS.has(b.kind) && !b.compareRunId) throw new AppError(422, "compare_required", "Pick the run to compare with.", { compareRunId: "Required" });
      if (b.compareRunId) {
        const other = await getRun(tx, u.tenantId, b.compareRunId);
        if (!COMPUTED.has(other.status)) throw new AppError(409, "run_not_ready", "The comparison run has no results yet.");
      }
      const ob = await this.outbox.add(tx, { type: "ecl.report", payload: { tenantId: u.tenantId, runId: id, reportKind: b.kind, format: b.format, compareRunId: b.compareRunId ?? null, requestedBy: u.id } });
      await tx.insert(eclExports).values({ id: ob, tenantId: u.tenantId, runId: id, kind: b.kind, format: b.format, requestedBy: u.id });
      await this.audit.record(tx, { action: "ecl.report.generate", entity: "ecl.run", entityId: id, after: { kind: b.kind, format: b.format, compareRunId: b.compareRunId ?? null, description: `${b.kind} report (${b.format})` } });
      return { queued: true as const, runId: id, kind: b.kind, jobId: `ob_${ob}` };
    });
  }

  bundle(u: WsUser, id: string, kind: "workbooks" | "inputs") {
    return this.tx.run(async (tx) => {
      const run = await getRun(tx, u.tenantId, id);
      if (kind === "workbooks" && !COMPUTED.has(run.status)) throw new AppError(409, "run_not_ready", "Output workbooks exist once the run is computed.");
      const ob = await this.outbox.add(tx, { type: "ecl.bundle", payload: { tenantId: u.tenantId, runId: id, kind, requestedBy: u.id } });
      await tx.insert(eclExports).values({ id: ob, tenantId: u.tenantId, runId: id, kind: `bundle_${kind}`, format: "zip", requestedBy: u.id });
      await this.audit.record(tx, { action: "ecl.run.bundle", entity: "ecl.run", entityId: id, after: { kind, description: `${kind} bundle` } });
      return { queued: true as const, runId: id, kind, jobId: `ob_${ob}` };
    });
  }

  /** Report/bundle job state by the jobId from generate/bundle: the UI polls this when the realtime ready event is missed. */
  async status(u: WsUser, id: string, jobId: string) {
    await this.tx.run((tx) => getRun(tx, u.tenantId, id));
    const job = await this.queues.get("ecl-io").getJob(jobId);
    if (!job) return { jobId, status: "pending" as const, fileId: null, error: null }; // still in the outbox (relayed within ~1 s)
    const d = job.data as { tenantId?: string; runId?: string };
    if (!["ecl.report", "ecl.bundle"].includes(job.name) || d.tenantId !== u.tenantId || d.runId !== id) throw notFound("Export");
    const state = await job.getState();
    if (state === "completed") return { jobId, status: "ready" as const, fileId: String((job.returnvalue as { fileId?: string } | null)?.fileId ?? "") || null, error: null };
    if (state === "failed" && job.attemptsMade >= (job.opts.attempts ?? 1)) return { jobId, status: "failed" as const, fileId: null, error: job.failedReason ?? "Export failed." };
    return { jobId, status: "pending" as const, fileId: null, error: null };
  }

  /** Re-build the output workbooks (e.g. after a failed ecl.workbooks job). */
  workbooks(u: WsUser, id: string) {
    return this.tx.run(async (tx) => {
      const run = await getRun(tx, u.tenantId, id);
      if (!COMPUTED.has(run.status)) throw new AppError(409, "run_not_ready", "Output workbooks exist once the run is computed.");
      await this.outbox.add(tx, { type: "ecl.workbooks", payload: { tenantId: u.tenantId, runId: id } });
      return { queued: true as const, runId: id, kind: "workbooks" };
    });
  }

  /** G1: export requests (ecl_exports) newest first, plus files from before that table; keyset on (at, id). Pending rows settle from their BullMQ job here. */
  async exports(u: WsUser, limit: number, cursor?: string) {
    await this.settle(u.tenantId);
    const cur = decodeCursor(cursor);
    return this.tx.run(async (tx) => {
      const list = await rows<{ id: string; file_id: string | null; name: string | null; purpose: string; by: string | null; at: Date; status: "ready" | "pending" | "failed"; size: number | null; error: string | null; kind: string | null; run_id: string | null; ref: string | null }>(tx, sql`
        select * from (
          select e.id, e.file_id, f.filename as name, case when e.kind like 'bundle_%' then 'ecl-bundle' else 'ecl-report' end as purpose, us.name as by, e.created_at as at,
            e.status, f.size, e.error, e.kind, e.run_id, r.ref
          from ecl_exports e left join files f on f.id = e.file_id left join users us on us.id = e.requested_by left join ecl_runs r on r.id = e.run_id
          where e.tenant_id = ${u.tenantId}
          union all
          select f.id, f.id, f.filename, f.purpose, us.name, f.created_at, case when f.status = 'uploaded' then 'ready' else 'pending' end, f.size, null, null, null, null
          from files f left join users us on us.id = f.created_by
          where f.tenant_id = ${u.tenantId} and f.purpose in ('ecl-report', 'ecl-bundle') and not exists (select 1 from ecl_exports e where e.file_id = f.id)
        ) x ${cur ? sql`where (x.at, x.id) < (${String(cur[0])}::timestamptz, ${String(cur[1])})` : sql``}
        order by x.at desc, x.id desc limit ${limit + 1}`);
      const p = page(list, limit, (r) => [new Date(r.at).toISOString(), r.id]);
      return {
        items: p.items.map((r) => ({ id: r.id, fileId: r.file_id, name: r.name ?? r.kind ?? "Export", purpose: r.purpose, by: r.by, at: new Date(r.at).toISOString(), status: r.status, size: r.size === null ? null : Number(r.size), error: r.error, kind: r.kind, run: r.run_id ? { id: r.run_id, ref: r.ref } : null })),
        nextCursor: p.nextCursor,
      };
    });
  }

  /** Moves pending ecl_exports rows to ready/failed from their job (completed jobs live 24 h, so the list settles them while they're fresh). */
  private async settle(tenantId: string) {
    const pending = await this.tx.run((tx) => tx.select().from(eclExports).where(and(eq(eclExports.tenantId, tenantId), eq(eclExports.status, "pending"))).limit(50));
    for (const e of pending) {
      const job = await this.queues.get("ecl-io").getJob(`ob_${e.id}`);
      const state = job ? await job.getState() : null;
      let patch: Partial<typeof eclExports.$inferInsert> | null = null;
      if (job && state === "completed") patch = { status: "ready", fileId: (job.returnvalue as { fileId?: string } | null)?.fileId ?? null };
      else if (job && state === "failed" && job.attemptsMade >= (job.opts.attempts ?? 1)) patch = { status: "failed", error: job.failedReason ?? "Export failed." };
      else if (!job && Date.now() - e.createdAt.getTime() > 86_400_000) patch = { status: "failed", error: "The export job expired before it finished." };
      if (patch) await this.tx.run((tx) => tx.update(eclExports).set({ ...patch, finishedAt: new Date() }).where(eq(eclExports.id, e.id)));
    }
  }

  fileDownload(u: WsUser, fileId: string) {
    return this.tx.run(async (tx) => {
      const [f] = await tx.select().from(files).where(and(eq(files.id, fileId), eq(files.tenantId, u.tenantId), inArray(files.purpose, PURPOSES)));
      if (!f || f.status !== "uploaded") throw notFound("File");
      return { url: await this.storage.presignGet(f.key, f.filename ?? undefined), expiresAt: ttl() };
    });
  }

  /** Output workbook (PD_CALCS, LOAN_DETAIL, …) as a short-lived signed link. */
  artifactDownload(u: WsUser, id: string, kind: string) {
    return this.tx.run(async (tx) => {
      await getRun(tx, u.tenantId, id);
      const k = kind.toUpperCase();
      const [a] = await tenantScoped(tx, eclOutputArtifacts, u.tenantId).select(and(eq(eclOutputArtifacts.runId, id), eq(eclOutputArtifacts.kind, k))).orderBy(desc(eclOutputArtifacts.createdAt)).limit(1);
      if (!a) throw new AppError(404, "artifact_not_found", `No output artifact of kind ${k}.`);
      return { url: await this.storage.presignGet(a.storagePath, ARTIFACT_FILENAMES[k] ?? `${k}.xlsx`), expiresAt: ttl() };
    });
  }
}
