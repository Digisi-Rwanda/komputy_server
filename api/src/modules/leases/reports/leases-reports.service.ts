import { Injectable } from "@nestjs/common";
import { and, desc, eq } from "drizzle-orm";
import { AuditService } from "@/core/db/audit";
import { newId } from "@/core/db/ids";
import { OutboxService } from "@/core/db/outbox";
import { tenantScoped } from "@/core/db/tenant";
import { TxService } from "@/core/db/tx";
import type { SessionUser } from "@/core/http/context";
import { StorageService } from "@/core/storage/storage.service";
import { files, leasePeriods } from "@/db/schema";
import { audit, iso, leaseInvalid, leaseNotFound, tid } from "../common";
import { LeasesPyJobs } from "../py-jobs";
import type { REPORT_KINDS } from "./leases-reports.dto";

export const REPORT_PURPOSE = "leases-report";
const KINDS: { kind: (typeof REPORT_KINDS)[number]; label: string; description: string }[] = [
  { kind: "roll_forward", label: "Roll forward", description: "Opening to closing liability and ROU asset with additions, interest, payments and modifications." },
  { kind: "maturity", label: "Maturity analysis", description: "Undiscounted payments by time band (IFRS 16.58)." },
  { kind: "current_split", label: "Current / non current", description: "Liability split due within and after 12 months." },
  { kind: "disclosure", label: "Disclosure pack", description: "IFRS 16 paragraphs 53 to 58 for the financial year to date." },
];

/**
 * File kinds: the worker (leases.report) writes `t/<tenant>/leases-report/<ulid>/leases-<kind>-<period>.csv` and its `files` row
 * (purpose "leases-report", created_by = requestedBy). Nest lists and signs downloads. "portfolio" is the awaited read model.
 */
@Injectable()
export class LeasesReportsService {
  constructor(private readonly tx: TxService, private readonly outbox: OutboxService, private readonly audit: AuditService, private readonly storage: StorageService, private readonly py: LeasesPyJobs) {}

  kinds() { return KINDS; }

  /** Overview / register figures (liability, ROU, current split, roll forward, maturity, expiries) as decimal strings. */
  async portfolio(u: SessionUser, period?: string) {
    const r = await this.py.run("leases.report", { tenantId: tid(u), reportKind: "portfolio", period: period ?? null, leaseId: null, requestedBy: u.id });
    return r.data as never; // shape checked by PortfolioOut
  }

  request(u: SessionUser, kind: (typeof REPORT_KINDS)[number], period: string) {
    const t = tid(u);
    return this.tx.run(async (tx) => {
      const [p] = await tenantScoped(tx, leasePeriods, t).select(eq(leasePeriods.key, period));
      if (!p) throw leaseInvalid("Pick an open or locked period.", "period");
      const fileId = newId(); // the worker writes its files row under this id, so the UI can wait for leases.report.ready {fileId}
      await this.outbox.add(tx, { type: "leases.report", payload: { tenantId: t, reportKind: kind, period, leaseId: null, requestedBy: u.id, fileId } });
      await audit(tx, this.audit, "report.request", "leases.report", p.id, { kind, period });
      return { queued: true as const, fileId };
    });
  }

  list(u: SessionUser) {
    const t = tid(u);
    return this.tx.run(async (tx) => {
      const fs = await tx.select().from(files).where(and(eq(files.tenantId, t), eq(files.purpose, REPORT_PURPOSE), eq(files.status, "uploaded"))).orderBy(desc(files.createdAt)).limit(200);
      return fs.map((f) => {
        const m = /^leases-(roll-forward|maturity|current-split|disclosure)-(\d{4}-\d{2})/.exec(f.filename ?? "");
        return { id: f.id, fileName: f.filename ?? "report", kind: m?.[1]?.replace(/-/g, "_") ?? null, period: m?.[2] ?? null, size: f.size, createdBy: f.createdBy, createdAt: iso(f.createdAt) };
      });
    });
  }

  download(u: SessionUser, id: string) {
    const t = tid(u);
    return this.tx.run(async (tx) => {
      const [f] = await tx.select().from(files).where(and(eq(files.id, id), eq(files.tenantId, t), eq(files.purpose, REPORT_PURPOSE), eq(files.status, "uploaded")));
      if (!f) throw leaseNotFound("Report not found.");
      return { url: await this.storage.presignGet(f.key, f.filename ?? undefined) };
    });
  }
}
