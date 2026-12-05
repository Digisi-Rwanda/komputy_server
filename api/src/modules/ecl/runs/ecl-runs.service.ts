import { Injectable } from "@nestjs/common";
import {
  and,
  asc,
  desc,
  eq,
  gte,
  inArray,
  isNull,
  ne,
  or,
  sql,
} from "drizzle-orm";
import { AuditService } from "@/core/db/audit";
import { bumpUsage } from "@/modules/entitlements/entitlements.read";
import type { Tx } from "@/core/db/db";
import { newId } from "@/core/db/ids";
import { OutboxService } from "@/core/db/outbox";
import { tenantScoped } from "@/core/db/tenant";
import { TxService } from "@/core/db/tx";
import type { SessionUser } from "@/core/http/context";
import { AppError, badRequest, notFound } from "@/core/http/errors";
import {
  MAX_UPLOAD_BYTES,
  StorageService,
} from "@/core/storage/storage.service";
import {
  eclEadResults,
  eclLgdResults,
  eclLoanSummaries,
  eclOutputArtifacts,
  eclPdObservationSnapshots,
  eclPdResults,
  eclRunExceptions,
  eclRunUploads,
  eclRuns,
  eclValidationJobs,
  engineVersions,
  entitlements,
  files,
} from "@/db/schema";
import {
  cancelMode,
  reconChecks,
  COMPUTING,
  canDelete,
  canRerun,
  canUpload,
  computeDecision,
  defaultProgress,
  EDITABLE,
  kindsFrom,
  progressStarted,
  QUOTA_STATUSES,
  quotaRefusal,
  statusFilter,
  uiStatus,
  type Kind,
} from "@/domain/ecl";
import {
  fail,
  getRun,
  rows,
  runView,
  runViews,
  runWhere,
  runYear,
  type RunFilter,
  DEFAULTS_KIND,
  SAMPLE_PERIOD,
  type RunRow,
} from "../shared";
import type { z } from "zod";
import type {
  CompleteUpload,
  CreateRun,
  ListRuns,
  StartUpload,
  UpdateRun,
} from "./ecl-runs.dto";

const XLSX =
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const ACTIVE_JOB_TTL_MS = 30 * 60_000;
type U = SessionUser & { tenantId: string };

@Injectable()
export class EclRunsService {
  constructor(
    private readonly tx: TxService,
    private readonly outbox: OutboxService,
    private readonly audit: AuditService,
    private readonly storage: StorageService,
  ) {}

  // ── reads
  list(u: U, q: z.infer<typeof ListRuns>) {
    return this.tx.run(async (tx) => {
      const csv = (v?: string) => (v ? v.split(",").map((t) => t.trim()).filter(Boolean) : undefined);
      const f: RunFilter = {
        statuses: q.status && q.status !== "all" ? csv(q.status)!.flatMap(statusFilter) : undefined,
        years: csv(q.year),
        creators: csv(q.creator),
        q: q.q,
        not: csv(q.not) as RunFilter["not"],
      };
      const items = await runViews(tx, u.tenantId, { ...f, limit: q.limit + 1, before: q.cursor, offset: q.cursor ? 0 : q.offset });
      const base = sql`ecl_runs r where r.tenant_id = ${u.tenantId} and `;
      const [{ n }] = await rows<{ n: number }>(tx, sql`select count(*)::int as n from ${base}${sql.join(runWhere(f, sql`coalesce(r.ref, '')`), sql` and `)}`);
      // facets over every live run, so the filter menus list all options
      const live = sql`ecl_runs r where r.tenant_id = ${u.tenantId} and r.deleted_at is null`;
      const year = await rows<{ value: string; n: number }>(tx, sql`select ${runYear} as value, count(*)::int as n from ${live} group by 1 order by 1 desc`);
      const creator = await rows<{ value: string; label: string; n: number }>(tx, sql`select r.created_by_user_id as value, coalesce(max(x.name), '') as label, count(*)::int as n from ecl_runs r left join users x on x.id = r.created_by_user_id where r.tenant_id = ${u.tenantId} and r.deleted_at is null group by 1 order by 2`);
      const status = await rows<{ value: string; n: number }>(tx, sql`select r.status::text as value, count(*)::int as n from ${live} group by 1`);
      return {
        items: items.slice(0, q.limit),
        nextCursor: items.length > q.limit ? items[q.limit - 1].id : null,
        total: n,
        facets: {
          year: year.filter((y) => y.value),
          creator,
          // shortcut: counted on the stored status (a draft whose inputs all passed counts as draft, not ready), exact once ui status is stored
          status: Object.entries(status.reduce<Record<string, number>>((a, x) => ({ ...a, [uiStatus(x.value)]: (a[uiStatus(x.value)] ?? 0) + x.n }), {})).map(([value, n]) => ({ value, n })),
        },
      };
    });
  }

  detail(u: U, id: string) {
    return this.tx.run(async (tx) => {
      const run = await getRun(tx, u.tenantId, id);
      return {
        ...(await runView(tx, u.tenantId, id)),
        ...(await this.inputsAndJobs(tx, u.tenantId, id)),
        reconciliation: reconChecks(run.reconciliation),
        reportingPeriod: run.reportingPeriod,
        description: run.description,
        combinePdFiles: run.combinePdFiles,
      };
    });
  }

  async inputsAndJobs(tx: Tx, tenantId: string, runId: string) {
    const ups = await tenantScoped(tx, eclRunUploads, tenantId)
      .select(eq(eclRunUploads.runId, runId))
      .orderBy(asc(eclRunUploads.kind), asc(eclRunUploads.createdAt));
    // latest job per scope
    const jobs = await tx
      .selectDistinctOn([eclValidationJobs.scope])
      .from(eclValidationJobs)
      .where(
        and(
          eq(eclValidationJobs.tenantId, tenantId),
          eq(eclValidationJobs.runId, runId),
        ),
      )
      .orderBy(eclValidationJobs.scope, desc(eclValidationJobs.createdAt));
    const jobOf = new Map(jobs.map((j) => [j.scope.toUpperCase(), j.id]));
    return {
      inputs: ups.map((x) => ({
        id: x.id,
        kind: x.kind,
        filename: x.originalFilename,
        size: x.fileSizeBytes,
        sha256: x.sha256,
        rows: x.rowCount,
        sheets: x.sheetCount,
        status: x.validationStatus,
        warningsAccepted: x.warningsAccepted,
        at: x.createdAt.toISOString(),
        jobId: jobOf.get(x.kind) ?? null,
      })),
      validation: jobs.map(jobOut),
    };
  }

  async quota(u: U) {
    return this.tx.run(async (tx) => {
      const q = await this.usage(tx, u.tenantId);
      return {
        state: q.state,
        used: q.used,
        limit: q.limit,
        unit: "runs / month",
      };
    });
  }

  private async usage(tx: Tx, tenantId: string, exceptRun?: string) {
    const [e] = await tx
      .select()
      .from(entitlements)
      .where(
        and(
          eq(entitlements.tenantId, tenantId),
          eq(entitlements.service, "ecl"),
        ),
      );
    const lim = (e?.limits ?? {}) as Record<string, unknown>;
    const limit = Number(lim.runs_month ?? lim.runsMonth ?? 0) || null;
    const month = new Date();
    month.setUTCDate(1);
    month.setUTCHours(0, 0, 0, 0);
    const [{ n }] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(eclRuns)
      .where(
        and(
          eq(eclRuns.tenantId, tenantId),
          isNull(eclRuns.deletedAt),
          gte(eclRuns.createdAt, month),
          inArray(eclRuns.status, [...QUOTA_STATUSES]),
          or(
            isNull(eclRuns.reportingPeriod),
            ne(eclRuns.reportingPeriod, SAMPLE_PERIOD),
          ),
          exceptRun ? ne(eclRuns.id, exceptRun) : undefined,
        ),
      );
    return { state: e?.state ?? "locked", limit, used: n };
  }

  private async engineVersion(tx: Tx) {
    const [v] = await tx
      .select({ version: engineVersions.version })
      .from(engineVersions)
      .where(
        and(
          eq(engineVersions.service, "ecl"),
          eq(engineVersions.isCurrent, true),
        ),
      )
      .limit(1);
    return v?.version ?? "v1.3.0";
  }

  // ── lifecycle
  create(u: U, b: z.infer<typeof CreateRun>, opts: { sample?: boolean } = {}) {
    return this.tx.run(async (tx) => {
      const q = await this.usage(tx, u.tenantId);
      const refusal = quotaRefusal(
        q.state,
        opts.sample ? null : q.limit,
        q.used,
      );
      if (refusal) throw fail(refusal);
      const id = await this.insertRun(
        tx,
        u,
        b,
        opts.sample ? SAMPLE_PERIOD : (b.reportingPeriod ?? null),
      );
      await this.audit.record(tx, {
        action: "ecl.run.create",
        entity: "ecl.run",
        entityId: id,
        after: { name: b.name, description: "Draft initialised" },
      });
      return runView(tx, u.tenantId, id);
    });
  }

  async insertRun(
    tx: Tx,
    u: U,
    b: z.infer<typeof CreateRun>,
    reportingPeriod: string | null,
    extra: Partial<typeof eclRuns.$inferInsert> = {},
  ) {
    const id = newId();
    const [t] = (await tx.execute(
      sql`select coalesce((select mapping->>'currency' from ecl_templates where tenant_id = ${u.tenantId} and kind = ${DEFAULTS_KIND} and deleted_at is null limit 1), currency) as currency from tenants where id = ${u.tenantId}`,
    )) as unknown as { currency: string }[];
    // count covers legacy null-ref runs (listed as row_number RUN-NNNN). shortcut: max+1 can collide under concurrent creates in one tenant, add a unique (tenant_id, ref) index if that shows up
    const [r] = (await tx.execute(
      sql`select greatest(count(*), coalesce(max(substring(ref from 5)::int) filter (where ref ~ '^RUN-[0-9]+$'), 0)) + 1 as n from ecl_runs where tenant_id = ${u.tenantId}`,
    )) as unknown as { n: number }[];
    await tenantScoped(tx, eclRuns, u.tenantId).insert({
      id,
      ref: `RUN-${String(r?.n ?? 1).padStart(4, "0")}`,
      createdByUserId: u.id,
      name: b.name.trim(),
      description: b.description?.trim() || null,
      reportingPeriod,
      reportingDate: b.reportingDate ?? null,
      currency: b.currency ?? t?.currency ?? "USD",
      combinePdFiles: b.combinePdFiles ?? true,
      status: "draft",
      engineVersion: await this.engineVersion(tx),
      ...extra,
    });
    await bumpUsage(tx, u.tenantId, "ecl");
    return id;
  }

  update(u: U, id: string, b: z.infer<typeof UpdateRun>) {
    return this.tx.run(async (tx) => {
      const run = await getRun(tx, u.tenantId, id, true);
      if (run.lockedAt || !EDITABLE.has(run.status))
        throw new AppError(
          409,
          "run_not_editable",
          "Run can only be updated while in draft.",
        );
      const set: Partial<typeof eclRuns.$inferInsert> = {
        updatedAt: new Date(),
      };
      if (b.name !== undefined) set.name = b.name.trim();
      if (b.description !== undefined) set.description = b.description?.trim() || null;
      if (b.currency !== undefined) set.currency = b.currency;
      if (b.reportingPeriod !== undefined)
        set.reportingPeriod = b.reportingPeriod?.trim() || null;
      if (
        b.combinePdFiles !== undefined &&
        b.combinePdFiles !== run.combinePdFiles
      ) {
        set.combinePdFiles = b.combinePdFiles;
        await this.resetValidation(tx, u.tenantId, id, "LGD"); // LGD/EAD read the PD curve built from these files
      }
      if (
        b.reportingDate !== undefined &&
        (b.reportingDate ?? null) !== run.reportingDate
      ) {
        set.reportingDate = b.reportingDate ?? null;
        await this.resetValidation(tx, u.tenantId, id, "EAD"); // the date decides which exposure rows are excluded
      }
      await tenantScoped(tx, eclRuns, u.tenantId).update(
        set,
        eq(eclRuns.id, id),
      );
      await this.audit.record(tx, {
        action: "ecl.run.update",
        entity: "ecl.run",
        entityId: id,
        before: {
          name: run.name,
          reportingDate: run.reportingDate,
          currency: run.currency,
        },
        after: b,
      });
      return runView(tx, u.tenantId, id);
    });
  }

  private async resetValidation(
    tx: Tx,
    tenantId: string,
    runId: string,
    from: Kind,
  ) {
    await tenantScoped(tx, eclRunUploads, tenantId).update(
      { validationStatus: null, warningsAccepted: false },
      and(
        eq(eclRunUploads.runId, runId),
        inArray(eclRunUploads.kind, kindsFrom(from)),
      ),
    );
  }

  remove(u: U, id: string) {
    return this.tx.run(async (tx) => {
      const run = await getRun(tx, u.tenantId, id, true);
      const r = canDelete(run.lockedAt !== null);
      if (r) throw fail(r);
      await tenantScoped(tx, eclRuns, u.tenantId).update(
        {
          deletedAt: new Date(),
          deletedByUserId: u.id,
          status: "deleted",
          updatedAt: new Date(),
        },
        eq(eclRuns.id, id),
      );
      await this.audit.record(tx, {
        action: "ecl.run.delete",
        entity: "ecl.run",
        entityId: id,
        before: { status: run.status },
        after: { description: "Retained for audit" },
      });
      return { ok: true as const };
    });
  }

  /** "Duplicate as new run": a fresh draft with the source's settings and no inputs (any status; rerun copies inputs). */
  duplicate(u: U, id: string, name?: string | null) {
    return this.tx.run(async (tx) => {
      const src = await getRun(tx, u.tenantId, id);
      const q = await this.usage(tx, u.tenantId);
      const refusal = quotaRefusal(q.state, src.reportingPeriod === SAMPLE_PERIOD ? null : q.limit, q.used);
      if (refusal) throw fail(refusal);
      const nid = await this.insertRun(
        tx,
        u,
        { name: name?.trim() || `${src.name} (copy)`, description: src.description, reportingDate: src.reportingDate, currency: src.currency, combinePdFiles: src.combinePdFiles },
        src.reportingPeriod === SAMPLE_PERIOD ? null : src.reportingPeriod,
      );
      await this.audit.record(tx, { action: "ecl.run.create", entity: "ecl.run", entityId: nid, after: { sourceRunId: id, description: `Duplicate of ${src.name}` } });
      return runView(tx, u.tenantId, nid);
    });
  }

  rerun(u: U, id: string, name?: string | null) {
    return this.tx.run(async (tx) => {
      const src = await getRun(tx, u.tenantId, id);
      if (!canRerun(src.status))
        throw new AppError(
          409,
          "run_not_completed",
          "Only completed runs can be rerun.",
        );
      const q = await this.usage(tx, u.tenantId);
      const refusal = quotaRefusal(q.state, null, 0);
      if (refusal) throw fail(refusal);
      const nid = await this.insertRun(
        tx,
        u,
        {
          name: name?.trim() || `${src.name} (rerun)`,
          reportingDate: src.reportingDate,
          currency: src.currency,
          combinePdFiles: src.combinePdFiles,
        },
        src.reportingPeriod,
        { supersedesRunId: src.id },
      );
      const ups = await tenantScoped(tx, eclRunUploads, u.tenantId).select(
        eq(eclRunUploads.runId, id),
      );
      if (ups.length)
        await tenantScoped(tx, eclRunUploads, u.tenantId).insert(
          ups.map(({ id: _i, tenantId: _t, createdAt: _c, ...x }) => ({
            ...x,
            id: newId(),
            runId: nid,
            validationStatus: "ok",
            warningsAccepted: true,
          })),
        );
      await this.audit.record(tx, {
        action: "ecl.run.rerun",
        entity: "ecl.run",
        entityId: nid,
        after: { sourceRunId: id, description: `Rerun of ${src.name}` },
      });
      return runView(tx, u.tenantId, nid);
    });
  }

  compute(u: U, id: string) {
    return this.tx.run(async (tx) => {
      const run = await getRun(tx, u.tenantId, id, true);
      const ups = await tenantScoped(tx, eclRunUploads, u.tenantId).select(
        eq(eclRunUploads.runId, id),
      );
      const d = computeDecision(
        {
          status: run.status,
          locked: run.lockedAt !== null,
          progressStarted: progressStarted(run.engineProgress),
          idleMs: Date.now() - run.updatedAt.getTime(),
        },
        ups,
      );
      if ("code" in d) throw fail(d);
      if (!d.dispatch)
        return { runId: id, status: run.status, dispatched: false };
      if (!COMPUTING.has(run.status)) {
        const q = await this.usage(tx, u.tenantId, id);
        const refusal = quotaRefusal(
          q.state,
          run.reportingPeriod === SAMPLE_PERIOD ? null : q.limit,
          q.used,
        );
        if (refusal) throw fail(refusal);
        if (run.status === "failed")
          await this.clearResults(tx, u.tenantId, id);
      }
      await tenantScoped(tx, eclRuns, u.tenantId).update(
        {
          status: "queued", // the worker refuses anything else (replaces the per-run lock)
          engineProgress: defaultProgress(),
          failureStage: null,
          failureMessage: null,
          failureRef: null,
          startedAt: null,
          finishedAt: null,
          totalEcl: null,
          totalOutstanding: null,
          coverageRatio: null,
          reconciliation: null,
          updatedAt: new Date(),
        },
        eq(eclRuns.id, id),
      );
      await this.outbox.add(tx, {
        type: "ecl.compute",
        payload: {
          tenantId: u.tenantId,
          runId: id,
          requestedBy: u.id,
          engineVersion: run.engineVersion,
        },
      });
      await this.audit.record(tx, {
        action: "ecl.run.compute",
        entity: "ecl.run",
        entityId: id,
        after: { description: `Engine ${run.engineVersion}` },
      });
      return { runId: id, status: "queued", dispatched: true };
    });
  }

  /** N3: stop a compute. Queued: failed now. Running: engine_progress.cancel, honoured by the worker before its next stage. */
  cancel(u: U, id: string) {
    return this.tx.run(async (tx) => {
      const run = await getRun(tx, u.tenantId, id, true);
      const mode = cancelMode(run.status);
      if (!mode) throw new AppError(409, "run_not_computing", "This run isn't computing.");
      const cancel = { by: u.name, byId: u.id, at: new Date().toISOString() };
      const progress = { ...((run.engineProgress as Record<string, unknown> | null) ?? {}), cancel };
      await tenantScoped(tx, eclRuns, u.tenantId).update(
        mode === "now"
          ? { status: "failed", engineProgress: progress, failureStage: "queued", failureMessage: `Cancelled by ${u.name} before compute started.`, failureRef: newId(), finishedAt: new Date(), updatedAt: new Date() }
          : { engineProgress: progress, updatedAt: new Date() },
        eq(eclRuns.id, id),
      );
      await this.audit.record(tx, { action: "ecl.run.cancel", entity: "ecl.run", entityId: id, after: { mode } });
      return { runId: id, status: mode === "now" ? "failed" : run.status, dispatched: false };
    });
  }

  private async clearResults(tx: Tx, tenantId: string, runId: string) {
    for (const t of [
      eclPdResults,
      eclLgdResults,
      eclEadResults,
      eclLoanSummaries,
      eclRunExceptions,
      eclPdObservationSnapshots,
      eclOutputArtifacts,
    ])
      await tenantScoped(tx, t, tenantId).delete(eq(t.runId, runId));
  }

  // ── uploads (browser → S3 multipart → complete → ecl.validate)
  startUpload(u: U, id: string, b: z.infer<typeof StartUpload>) {
    return this.tx.run(async (tx) => {
      const run = await getRun(tx, u.tenantId, id);
      const r = canUpload(run.status, run.lockedAt !== null);
      if (r) throw fail(r);
      if (b.size > MAX_UPLOAD_BYTES)
        throw new AppError(
          413,
          "file_too_large",
          `File exceeds the maximum upload size of ${MAX_UPLOAD_BYTES / 1024 / 1024} MB.`,
        );
      if (!b.filename.toLowerCase().endsWith(".xlsx"))
        throw new AppError(
          415,
          "invalid_file",
          "Upload an Excel workbook (.xlsx).",
        );
      const key = StorageService.key(
        u.tenantId,
        `ecl/${id}/${b.kind}`,
        b.filename,
      );
      const plan = await this.storage.createMultipart(
        key,
        b.contentType || XLSX,
        b.size,
      );
      const fileId = newId();
      await tx.insert(files).values({
        id: fileId,
        tenantId: u.tenantId,
        purpose: "ecl.input",
        key,
        filename: b.filename,
        contentType: b.contentType || XLSX,
        size: b.size,
        status: "pending",
        uploadId: plan.uploadId,
        createdBy: u.id,
      });
      return { fileId, ...plan };
    });
  }

  completeUpload(u: U, id: string, b: z.infer<typeof CompleteUpload>) {
    return this.tx.run(async (tx) => {
      const run = await getRun(tx, u.tenantId, id, true);
      const r = canUpload(run.status, run.lockedAt !== null);
      if (r) throw fail(r);
      const [f] = await tx
        .select()
        .from(files)
        .where(
          and(
            eq(files.id, b.fileId),
            eq(files.tenantId, u.tenantId),
            eq(files.purpose, "ecl.input"),
          ),
        );
      const prefix = `t/${u.tenantId}/ecl/${id}/`;
      if (!f || !f.key.startsWith(prefix) || f.uploadId !== b.uploadId)
        throw new AppError(
          400,
          "invalid_key",
          "That upload doesn't belong to this run.",
        );
      if (f.status !== "pending")
        throw new AppError(
          409,
          "already_completed",
          "This upload is already complete.",
        );
      const kind = f.key.slice(prefix.length).split("/")[0] as Kind;
      await this.storage.completeMultipart(f.key, b.uploadId, b.parts);
      const head = await this.storage.head(f.key);
      if (!head)
        throw new AppError(
          422,
          "upload_missing",
          "The file didn't reach storage. Upload it again.",
        );
      if (head.size > MAX_UPLOAD_BYTES) {
        await this.storage.delete(f.key);
        throw new AppError(
          413,
          "file_too_large",
          `File exceeds the maximum upload size of ${MAX_UPLOAD_BYTES / 1024 / 1024} MB.`,
        );
      }
      await tx
        .update(files)
        .set({ status: "uploaded", size: head.size, updatedAt: new Date() })
        .where(eq(files.id, f.id));
      const ups = tenantScoped(tx, eclRunUploads, u.tenantId);
      // PD may span several workbooks (combined); LGD and EAD are one file each, so a new one replaces the old.
      if (kind !== "PD") {
        const old = await ups.select(
          and(eq(eclRunUploads.runId, id), eq(eclRunUploads.kind, kind)),
        );
        await ups.delete(
          and(eq(eclRunUploads.runId, id), eq(eclRunUploads.kind, kind)),
        );
        for (const o of old)
          if (!(await this.sharedKey(tx, u.tenantId, o.storagePath, id)))
            await this.storage.delete(o.storagePath).catch(() => undefined);
      }
      const uploadId = newId();
      // shortcut: sha256/sheet/row counts are filled by ecl.validate (it reads the bytes anyway); hashing here would stream 20 MB through the API.
      await ups.insert({
        id: uploadId,
        runId: id,
        kind,
        originalFilename: f.filename ?? "upload.xlsx",
        sha256: "",
        storagePath: f.key,
        fileSizeBytes: head.size,
      });
      await this.resetValidation(tx, u.tenantId, id, kind);
      const job = await this.enqueueValidation(tx, u, id, kind);
      await this.audit.record(tx, {
        action: "ecl.run.upload",
        entity: "ecl.run",
        entityId: id,
        after: {
          kind,
          filename: f.filename,
          size: head.size,
          description: f.filename,
        },
      });
      return {
        id: uploadId,
        kind,
        filename: f.filename ?? "upload.xlsx",
        size: head.size,
        sha256: "",
        rows: null,
        sheets: null,
        status: null,
        warningsAccepted: false,
        at: new Date().toISOString(),
        jobId: job.jobId,
      };
    });
  }

  /** Rerun copies share storage objects with their source run: never delete a key another upload row still points at. */
  private async sharedKey(
    tx: Tx,
    tenantId: string,
    key: string,
    runId: string,
  ) {
    const [x] = await tenantScoped(tx, eclRunUploads, tenantId)
      .select(
        and(eq(eclRunUploads.storagePath, key), ne(eclRunUploads.runId, runId)),
      )
      .limit(1);
    return !!x;
  }

  deleteUpload(u: U, id: string, uploadId: string) {
    return this.tx.run(async (tx) => {
      const run = await getRun(tx, u.tenantId, id, true);
      const r = canUpload(run.status, run.lockedAt !== null);
      if (r) throw fail(r);
      const ups = tenantScoped(tx, eclRunUploads, u.tenantId);
      const [up] = await ups.select(
        and(eq(eclRunUploads.id, uploadId), eq(eclRunUploads.runId, id)),
      );
      if (!up) throw notFound("Upload");
      await ups.delete(eq(eclRunUploads.id, uploadId));
      await this.resetValidation(tx, u.tenantId, id, up.kind as Kind);
      if (!(await this.sharedKey(tx, u.tenantId, up.storagePath, id)))
        await this.storage.delete(up.storagePath).catch(() => undefined);
      await this.audit.record(tx, {
        action: "ecl.run.upload_delete",
        entity: "ecl.run",
        entityId: id,
        before: { kind: up.kind, filename: up.originalFilename },
      });
      return { ok: true as const };
    });
  }

  /** One active job per (run, scope): a double click joins it; an abandoned one (> 30 min) is replaced. */
  private async enqueueValidation(
    tx: Tx,
    u: U,
    runId: string,
    kind: Kind,
  ) {
    const scope = kind.toLowerCase() as "pd" | "lgd" | "ead";
    const jobs = tenantScoped(tx, eclValidationJobs, u.tenantId);
    const [active] = await jobs
      .select(
        and(
          eq(eclValidationJobs.runId, runId),
          eq(eclValidationJobs.scope, scope),
          inArray(eclValidationJobs.status, ["queued", "running"]),
        ),
      )
      .for("update");
    if (active && Date.now() - active.updatedAt.getTime() < ACTIVE_JOB_TTL_MS)
      return jobOut(active);
    if (active)
      await jobs.update(
        {
          status: "error",
          error: {
            code: "ABANDONED",
            detail: "Validation was interrupted.",
            status: 500,
          },
          updatedAt: new Date(),
        },
        eq(eclValidationJobs.id, active.id),
      );
    const jobId = newId();
    await jobs.insert({ id: jobId, runId, scope, status: "queued" });
    await this.outbox.add(tx, { type: "ecl.validate", payload: { tenantId: u.tenantId, runId, jobId, scope, requestedBy: u.id } });
    await this.audit.record(tx, { action: "ecl.run.validate", entity: "ecl.run", entityId: runId, after: { kind, jobId, description: `${kind} validation started` } });
    return { jobId, runId, scope, status: "queued" };
  }

  validate(u: U, id: string, scope: "pd" | "lgd" | "ead") {
    return this.tx.run(async (tx) => {
      const run = await getRun(tx, u.tenantId, id, true);
      const r = canUpload(run.status, run.lockedAt !== null);
      if (r) throw fail(r);
      const kind = scope.toUpperCase() as Kind;
      const [up] = await tenantScoped(tx, eclRunUploads, u.tenantId)
        .select(and(eq(eclRunUploads.runId, id), eq(eclRunUploads.kind, kind)))
        .orderBy(desc(eclRunUploads.createdAt))
        .limit(1);
      if (!up)
        throw new AppError(
          400,
          "missing_uploads",
          `Upload the ${kind} file first.`,
        );
      return this.enqueueValidation(tx, u, id, kind);
    });
  }

  job(u: U, id: string, jobId: string) {
    return this.tx.run(async (tx) => {
      const [j] = await tenantScoped(tx, eclValidationJobs, u.tenantId).select(
        and(eq(eclValidationJobs.id, jobId), eq(eclValidationJobs.runId, id)),
      );
      if (!j)
        throw new AppError(
          404,
          "job_not_found",
          "Validation job not found; validate again.",
        );
      return jobOut(j);
    });
  }

  acceptWarnings(u: U, id: string, kind: Kind, comment?: string) {
    return this.tx.run(async (tx) => {
      const run = await getRun(tx, u.tenantId, id, true);
      if (run.lockedAt)
        throw new AppError(
          409,
          "run_locked",
          "This run is signed off and locked.",
        );
      const ups = tenantScoped(tx, eclRunUploads, u.tenantId);
      const w = and(
        eq(eclRunUploads.runId, id),
        eq(eclRunUploads.kind, kind),
        eq(eclRunUploads.validationStatus, "warn"),
      );
      const hit = await ups.select(w);
      if (!hit.length)
        throw badRequest(`There are no ${kind} warnings to accept.`);
      await ups.update({ warningsAccepted: true }, w);
      await this.audit.record(tx, {
        action: "ecl.run.accept_warnings",
        entity: "ecl.run",
        entityId: id,
        after: {
          kind,
          accepted: hit.length,
          comment,
          description: `${kind} review items accepted${comment ? `: “${comment}”` : ""}`,
        },
      });
      return { kind, accepted: hit.length };
    });
  }

  pdPreview(u: U, id: string) {
    return this.tx.run(async (tx) => {
      await getRun(tx, u.tenantId, id);
      await this.outbox.add(tx, {
        type: "ecl.pd_preview",
        payload: { tenantId: u.tenantId, runId: id, requestedBy: u.id },
      });
      return { ok: true as const };
    });
  }

  /** Latest ecl.pd_preview snapshot (one row per run, replaced by each preview). */
  pdPreviewRead(u: U, id: string) {
    return this.tx.run(async (tx) => {
      await getRun(tx, u.tenantId, id);
      const [s] = await tenantScoped(tx, eclPdObservationSnapshots, u.tenantId).select(eq(eclPdObservationSnapshots.runId, id)).limit(1);
      return s
        ? { status: "ready" as const, engineVersion: s.engineVersion, createdAt: s.createdAt.toISOString(), payload: s.payload }
        : { status: "none" as const, engineVersion: null, createdAt: null, payload: null };
    });
  }

  /** Presigned GET of one original input (Inputs tab). */
  inputDownload(u: U, id: string, uploadId: string) {
    return this.tx.run(async (tx) => {
      await getRun(tx, u.tenantId, id);
      const [up] = await tenantScoped(tx, eclRunUploads, u.tenantId).select(
        and(eq(eclRunUploads.id, uploadId), eq(eclRunUploads.runId, id)),
      );
      if (!up) throw notFound("Upload");
      return {
        url: await this.storage.presignGet(up.storagePath, up.originalFilename),
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
      };
    });
  }
}

const jobOut = (j: typeof eclValidationJobs.$inferSelect) => ({
  jobId: j.id,
  runId: j.runId,
  scope: j.scope,
  status: j.status,
  ...(j.result != null && { result: j.result }),
  ...(j.error != null && { error: j.error }),
});
