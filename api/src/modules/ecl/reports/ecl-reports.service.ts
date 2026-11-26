import { Injectable } from "@nestjs/common";
import { and, desc, eq, inArray } from "drizzle-orm";
import type { z } from "zod";
import { AuditService } from "@/core/db/audit";
import { OutboxService } from "@/core/db/outbox";
import { tenantScoped } from "@/core/db/tenant";
import { TxService } from "@/core/db/tx";
import { AppError, notFound } from "@/core/http/errors";
import { QueueService } from "@/core/queue/queues";
import { StorageService } from "@/core/storage/storage.service";
import { eclOutputArtifacts, files, users } from "@/db/schema";
import { ARTIFACT_FILENAMES, COMPUTED, REPORT_KINDS } from "@/domain/ecl";
import { getRun, type WsUser } from "../shared";
import type { GenerateReport } from "./ecl-reports.dto";

const PURPOSES = ["ecl-report", "ecl-bundle"];
const TWO_RUNS = new Set<string>(REPORT_KINDS.filter((k) => k.twoRuns).map((k) => k.id));
const PRE_COMPUTE = new Set(["pd_calcs", "ecl_preview"]); // built from validated inputs, before compute
const ttl = () => new Date(Date.now() + 300_000).toISOString();

/** Report exports and downloads (engine runs/reports.py, results.get_presigned_download/build_workbooks_bundle). */
@Injectable()
export class EclReportsService {
  constructor(private readonly tx: TxService, private readonly outbox: OutboxService, private readonly audit: AuditService, private readonly storage: StorageService, private readonly queues: QueueService) {}

  kinds() { return REPORT_KINDS.map((k) => ({ ...k })); }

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
      await this.audit.record(tx, { action: "ecl.report.generate", entity: "ecl.run", entityId: id, after: { kind: b.kind, format: b.format, compareRunId: b.compareRunId ?? null, description: `${b.kind} report (${b.format})` } });
      return { queued: true as const, runId: id, kind: b.kind, jobId: `ob_${ob}` };
    });
  }

  bundle(u: WsUser, id: string, kind: "workbooks" | "inputs") {
    return this.tx.run(async (tx) => {
      const run = await getRun(tx, u.tenantId, id);
      if (kind === "workbooks" && !COMPUTED.has(run.status)) throw new AppError(409, "run_not_ready", "Output workbooks exist once the run is computed.");
      const ob = await this.outbox.add(tx, { type: "ecl.bundle", payload: { tenantId: u.tenantId, runId: id, kind, requestedBy: u.id } });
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

  /** Recent exports of this workspace (files rows written by the report/bundle jobs). */
  exports(u: WsUser) {
    return this.tx.run(async (tx) => {
      const list = await tx.select({ f: files, by: users.name }).from(files).leftJoin(users, eq(users.id, files.createdBy))
        .where(and(eq(files.tenantId, u.tenantId), inArray(files.purpose, PURPOSES))).orderBy(desc(files.createdAt)).limit(50);
      return list.map(({ f, by }) => ({ id: f.id, name: f.filename ?? f.key.split("/").pop()!, purpose: f.purpose, by, at: f.createdAt.toISOString(), status: f.status === "uploaded" ? ("ready" as const) : ("pending" as const), size: f.size }));
    });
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
