import { Injectable } from "@nestjs/common";
import { and, desc, eq, inArray, isNotNull, or } from "drizzle-orm";
import type { z } from "zod";
import { principalOf } from "@/core/auth/principal";
import { tenantScoped } from "@/core/db/tenant";
import { TxService } from "@/core/db/tx";
import type { SessionUser } from "@/core/http/context";
import { leaseJournalBatches, leases, leaseSetupVersions, leaseVersions } from "@/db/schema";
import { canReview } from "@/domain/leases";
import { iso, nameMap, tid, type VersionRow } from "../common";
import type { Item } from "./leases-inbox.dto";

type It = z.infer<typeof Item>;
const SETUP_LABEL: Record<string, string> = { gl: "GL mapping", curves: "Rate curve", policies: "Policies" };
/** "85101849.94" → "85,101,849.94": grouped from the decimal string, never through a float. */
const grouped = (d: string) => { const [i, f] = String(d).split("."); return i.replace(/\B(?=(\d{3})+(?!\d))/g, ",") + (f ? `.${f}` : ""); };
const EVENT_LABEL: Record<string, string> = { index: "Index change", term: "Term change", modification: "Modification", termination: "Termination", sublease: "Sublease", sublease_end: "Sublease ended early", impairment: "Impairment" };

/** Waiting for me (I'm the chosen approver / can review), submitted by me (in review or returned), done (decided by or for me). */
@Injectable()
export class LeasesInboxService {
  constructor(private readonly tx: TxService) {}

  get(u: SessionUser) {
    const t = tid(u), me = u.id, reviewer = canReview(principalOf(u));
    return this.tx.run(async (tx) => {
      const names = await nameMap(tx, t), nm = (id: string | null) => (id ? (names.get(id) ?? "Someone") : "Someone");
      const vs = await tenantScoped(tx, leaseVersions, t).select(or(
        and(eq(leaseVersions.status, "in_review"), or(eq(leaseVersions.approverId, me), eq(leaseVersions.submittedBy, me))),
        and(eq(leaseVersions.status, "returned"), eq(leaseVersions.submittedBy, me)),
        and(isNotNull(leaseVersions.decidedAt), or(eq(leaseVersions.decidedBy, me), eq(leaseVersions.submittedBy, me))),
      )).orderBy(desc(leaseVersions.submittedAt)).limit(300);
      const ls = new Map((vs.length ? await tenantScoped(tx, leases, t).select(inArray(leases.id, [...new Set(vs.map((v) => v.leaseId))])) : []).map((l) => [l.id, l]));
      const leaseItem = (v: VersionRow): It | null => {
        const l = ls.get(v.leaseId);
        if (!l) return null;
        const ev = v.event !== "initial";
        const ret = [...((v.comments as { kind: string; text: string }[]) ?? [])].reverse().find((c) => c.kind === "return");
        return {
          id: v.id, type: ev ? "event" : "lease", title: ev ? `Event · ${EVENT_LABEL[v.event] ?? v.event} ${l.code}` : `New lease · ${l.name}`,
          meta: `${l.code} · ${nm(v.submittedBy ?? v.createdBy)}${v.calcLiability ? ` · liability ${l.currency} ${grouped(v.calcLiability)}` : ""}`,
          at: iso(v.status === "in_review" ? v.submittedAt : (v.decidedAt ?? v.submittedAt)), by: nm(v.submittedBy ?? v.createdBy), byId: v.submittedBy ?? v.createdBy, status: v.status,
          leaseId: l.id, lease: l.code, version: v.n, rev: l.rev, liability: v.calcLiability, rou: v.calcRou, ...(v.status === "returned" && ret && { returnComment: ret.text }),
        };
      };
      const sv = await tenantScoped(tx, leaseSetupVersions, t).select(or(eq(leaseSetupVersions.status, "in_review"), eq(leaseSetupVersions.createdBy, me), eq(leaseSetupVersions.approvedBy, me)))
        .orderBy(desc(leaseSetupVersions.createdAt)).limit(100);
      const setupItem = (s: typeof leaseSetupVersions.$inferSelect): It => ({
        id: s.id, type: "setup", title: `Setup change · ${SETUP_LABEL[s.kind] ?? s.kind} v${s.version}`, meta: `${s.reason} · ${nm(s.createdBy)}`,
        at: iso(s.status === "approved" ? s.approvedAt : s.createdAt), by: nm(s.createdBy), byId: s.createdBy, status: s.status, setupKind: s.kind, version: s.version,
      });
      const bs = await tenantScoped(tx, leaseJournalBatches, t).select(or(eq(leaseJournalBatches.status, "draft"), eq(leaseJournalBatches.approvedBy, me), eq(leaseJournalBatches.createdBy, me)))
        .orderBy(desc(leaseJournalBatches.createdAt)).limit(50);
      const batchItem = (b: typeof leaseJournalBatches.$inferSelect): It => ({
        id: b.id, type: "journal", title: `Journal batch · ${b.code}`, meta: `${b.period} close · ${nm(b.createdBy)}`, at: iso(b.approvedAt ?? b.createdAt), by: nm(b.createdBy), byId: b.createdBy,
        status: b.status, due: b.status === "draft", batchCode: b.code, period: b.period,
      });
      const pick = <T>(xs: T[], f: (x: T) => It | null) => xs.map(f).filter((x): x is It => !!x);
      return {
        waiting: [
          ...pick(vs.filter((v) => v.status === "in_review" && v.approverId === me && v.createdBy !== me && v.submittedBy !== me), leaseItem),
          ...(reviewer ? sv.filter((s) => s.status === "in_review" && s.createdBy !== me).map(setupItem) : []),
          ...(reviewer ? bs.filter((b) => b.status === "draft" && b.createdBy !== me).map(batchItem) : []),
        ],
        submitted: [
          ...pick(vs.filter((v) => v.submittedBy === me && (v.status === "in_review" || v.status === "returned")), leaseItem),
          ...sv.filter((s) => s.createdBy === me && s.status === "in_review").map(setupItem),
        ],
        done: [
          ...pick(vs.filter((v) => v.decidedAt && v.status !== "in_review" && (v.decidedBy === me || (v.submittedBy === me && v.status === "approved"))), leaseItem),
          ...sv.filter((s) => s.status === "approved" && s.approvedBy === me && s.createdBy !== me).map(setupItem),
          ...bs.filter((b) => b.approvedBy === me).map(batchItem),
        ].sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, 100),
      };
    });
  }
}
