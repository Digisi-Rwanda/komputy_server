import { createHash } from "node:crypto";
import { Injectable } from "@nestjs/common";
import { and, asc, desc, eq, ne, sql } from "drizzle-orm";
import type { Tx } from "@/core/db/db";
import { RealtimeService } from "@/core/realtime/realtime.service";
import { textPdf } from "@/core/storage/pdf";
import { initialSteps, nextMonthKey, type Step } from "@/domain/leases";
import { LeasesInboxService } from "../inbox/leases-inbox.service";
import { AuditService } from "@/core/db/audit";
import { newId } from "@/core/db/ids";
import { OutboxService } from "@/core/db/outbox";
import { tenantScoped } from "@/core/db/tenant";
import { TxService } from "@/core/db/tx";
import type { SessionUser } from "@/core/http/context";
import { StorageService } from "@/core/storage/storage.service";
import { entitlements, files, leaseCloseRuns, leasePeriods } from "@/db/schema";
import { audit, iso, leaseInvalid, leaseNotFound, nameMap, rows, tid } from "../common";
import { LeasesPyJobs } from "../py-jobs";
import type { REPORT_KINDS } from "./leases-reports.dto";

export const REPORT_PURPOSE = "leases-report";
const KINDS: { kind: (typeof REPORT_KINDS)[number]; label: string; description: string }[] = [
  { kind: "roll_forward", label: "Roll forward", description: "Opening to closing liability and ROU asset with additions, interest, payments and modifications." },
  { kind: "maturity", label: "Maturity analysis", description: "Undiscounted payments by time band (IFRS 16.58)." },
  { kind: "current_split", label: "Current / non current", description: "Liability split due within and after 12 months." },
  { kind: "disclosure", label: "IFRS 16 notes (Excel)", description: "The lease notes for the financial statements with comparatives: policy, right-of-use assets, liabilities, profit or loss, cash, maturity and commitments." },
  { kind: "close_checklist", label: "Close checklist", description: "The period's close steps with who completed each, when, and their notes." },
];
const STEP_LABEL: Record<string, string> = { cutoff: "Cut off", rates: "Rates", events: "Lease events", generate: "Generate journals", matching: "Payment matching", reconcile: "Reconcile", approve: "Approve journals", post: "Post to GL" };
/** N9 lines: one per close step (initial steps when the close hasn't started). */
export const checklistLines = (period: string, periodStatus: string, steps: Step[], names: Map<string, string>) => [
  { text: `IFRS 16 close checklist: ${period} (${periodStatus})`, bold: true }, { text: "" },
  ...steps.flatMap((s, i) => [
    { text: `${i + 1}. ${STEP_LABEL[s.id] ?? s.id}: ${s.status === "done" ? "Done" : s.status === "warning" ? "Done with warnings" : s.status === "locked" ? "Not yet available" : "To do"}`, bold: true },
    { text: s.doneBy ? `    By ${names.get(s.doneBy) ?? s.doneBy}${s.doneAt ? ` on ${s.doneAt.slice(0, 16).replace("T", " ")} UTC` : ""}` : "    Not completed" },
    ...(s.note ? [{ text: `    Note: ${s.note.slice(0, 110)}` }] : []),
  ]),
];

/**
 * File kinds: the worker (leases.report) writes `t/<tenant>/leases-report/<ulid>/leases-<kind>-<period>.csv` and its `files` row
 * (purpose "leases-report", created_by = requestedBy). Nest lists and signs downloads. "portfolio" is the awaited read model.
 */
@Injectable()
export class LeasesReportsService {
  constructor(private readonly tx: TxService, private readonly outbox: OutboxService, private readonly audit: AuditService, private readonly storage: StorageService, private readonly py: LeasesPyJobs, private readonly rt: RealtimeService, private readonly inbox: LeasesInboxService) {}

  kinds() { return KINDS; }

  /** Overview / register figures (liability, ROU, current split, roll forward, maturity, expiries) as decimal strings. */
  async portfolio(u: SessionUser, period?: string) {
    const r = await this.py.run("leases.report", { tenantId: tid(u), reportKind: "portfolio", period: period ?? null, leaseId: null, requestedBy: u.id });
    return r.data as never; // shape checked by PortfolioOut
  }

  /** The IFRS 16 notes, on screen (the Excel download is the "disclosure" report). */
  async notes(u: SessionUser, period?: string) {
    const r = await this.py.run("leases.report", { tenantId: tid(u), reportKind: "notes", period: period ?? null, leaseId: null, requestedBy: u.id });
    return r.data as never; // shape checked by NotesOut
  }

  request(u: SessionUser, kind: (typeof REPORT_KINDS)[number], period: string) {
    const t = tid(u);
    return this.tx.run(async (tx) => {
      const [p] = await tenantScoped(tx, leasePeriods, t).select(eq(leasePeriods.key, period));
      if (!p) throw leaseInvalid("Pick an open or locked period.", "period");
      const fileId = newId(); // the worker writes its files row under this id, so the UI can wait for leases.report.ready {fileId}
      if (kind === "close_checklist") return this.checklist(tx, u, p, fileId);
      await this.outbox.add(tx, { type: "leases.report", payload: { tenantId: t, reportKind: kind, period, leaseId: null, requestedBy: u.id, fileId } });
      await audit(tx, this.audit, "report.request", "leases.report", p.id, { kind, period });
      return { queued: true as const, fileId };
    });
  }

  /** N9: built here (the close state is Nest's), stored like the worker's reports, same ready event. */
  private async checklist(tx: Tx, u: SessionUser, p: typeof leasePeriods.$inferSelect, fileId: string) {
    const t = tid(u);
    const [c] = await tenantScoped(tx, leaseCloseRuns, t).select(eq(leaseCloseRuns.period, p.key));
    const raw = textPdf(checklistLines(p.key, p.status, (c?.steps as Step[]) ?? initialSteps(), await nameMap(tx, t)));
    const name = `leases-close-checklist-${p.key}.pdf`, key = `t/${t}/${REPORT_PURPOSE}/${fileId}/${name}`;
    await this.storage.put(key, raw, "application/pdf");
    await tx.insert(files).values({ id: fileId, tenantId: t, purpose: REPORT_PURPOSE, key, filename: name, contentType: "application/pdf", size: raw.length, sha256: createHash("sha256").update(raw).digest("hex"), status: "uploaded", createdBy: u.id });
    await audit(tx, this.audit, "report.request", "leases.report", p.id, { kind: "close_checklist", period: p.key });
    await this.rt.emit({ tenantId: t }, "leases.report.ready", { fileId, kind: "close_checklist", period: p.key });
    return { queued: true as const, fileId };
  }

  /** N6: the overview in one call (portfolio read model + rundown, due payments, period, inbox, plan limit). */
  async dashboard(u: SessionUser) {
    const t = tid(u);
    const pf = (await this.portfolio(u)) as unknown as { period: string; currency: string; overview: { liability: string; rou: string; active: number; expiries: [string, string, string, string, string, string][] } };
    const inbox = await this.inbox.get(u);
    return this.tx.run(async (tx) => {
      const start = pf.period, next = nextMonthKey(start);
      const approved = sql`exists (select 1 from lease_versions v where v.lease_id = b.lease_id and v.tenant_id = b.tenant_id and v.status = 'approved')`;
      // i = -1 is the prior month (lastLiability / lastRou), then 36 months from the period.
      const months = await rows<{ month: string; liability: string; rou: string }>(tx, sql`
        with m as (select to_char(to_date(${start}, 'YYYY-MM') + make_interval(months => i), 'YYYY-MM') as k, i from generate_series(-1, 35) i),
        agg as (select r->>'month' as k, sum((r->>'liabClosing')::numeric) as l, sum((r->>'rouClosing')::numeric) as o
                from lease_books b, jsonb_array_elements(b.rows) r where b.tenant_id = ${t} and ${approved} and r->>'month' >= (select min(k) from m) group by 1)
        select m.k as month, round(coalesce(agg.l, 0), 2)::text as liability, round(coalesce(agg.o, 0), 2)::text as rou
        from m left join agg on agg.k = m.k order by m.i`);
      const [due] = await rows<{ amount: string; count: number; due: string | null }>(tx, sql`
        select round(coalesce(sum((r->>'payments')::numeric), 0), 2)::text as amount, count(*)::int as count, min(r->>'periodEnd') as due
        from lease_books b, jsonb_array_elements(b.rows) r
        where b.tenant_id = ${t} and ${approved} and r->>'month' = ${next} and coalesce((r->>'payments')::numeric, 0) > 0`);
      const [per] = await tenantScoped(tx, leasePeriods, t).select(ne(leasePeriods.status, "locked")).orderBy(asc(leasePeriods.key)).limit(1); // the period being closed
      const [c] = per ? await tenantScoped(tx, leaseCloseRuns, t).select(eq(leaseCloseRuns.period, per.key)) : [];
      const [ent] = await tx.select({ limits: entitlements.limits }).from(entitlements).where(and(eq(entitlements.tenantId, t), eq(entitlements.service, "leases")));
      const o = pf.overview, [last, ...rundown] = months;
      return {
        currency: pf.currency,
        totals: { liability: o.liability, rou: o.rou, lastLiability: last?.liability ?? null, lastRou: last?.rou ?? null, active: o.active, limit: (ent?.limits as { active_leases?: number } | null)?.active_leases ?? null },
        rundown,
        // shortcut: "next 30 days" = next month's scheduled payments (schedules are monthly); due = earliest period end among them.
        next30: due,
        expiring: o.expiries.map(([id, code, name, counterparty, end, liability]) => ({ id, code, name, counterparty, end, liability })),
        period: per ? { key: per.key, status: per.status, started: !!c, steps: (c?.steps as Step[] | undefined) ?? initialSteps() } : null,
        inbox: { waiting: inbox.waiting.length, submitted: inbox.submitted.length },
      };
    });
  }

  list(u: SessionUser) {
    const t = tid(u);
    return this.tx.run(async (tx) => {
      const fs = await tx.select().from(files).where(and(eq(files.tenantId, t), eq(files.purpose, REPORT_PURPOSE), eq(files.status, "uploaded"))).orderBy(desc(files.createdAt)).limit(200);
      return fs.map((f) => {
        const m = /^leases-(roll-forward|maturity|current-split|disclosure|close-checklist)-(\d{4}-\d{2})/.exec(f.filename ?? "");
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
