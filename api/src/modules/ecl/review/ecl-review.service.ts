import { Injectable } from "@nestjs/common";
import { and, asc, eq, sql } from "drizzle-orm";
import { principalOf } from "@/core/auth/principal";
import { AuditService } from "@/core/db/audit";
import type { Tx } from "@/core/db/db";
import { newId } from "@/core/db/ids";
import { OutboxService } from "@/core/db/outbox";
import { tenantScoped } from "@/core/db/tenant";
import { TxService } from "@/core/db/tx";
import { AppError } from "@/core/http/errors";
import { eclRunReviewEvents, eclRuns, users } from "@/db/schema";
import { canApprove } from "@/domain/auth/policy";
import { NEXT, reviewRefusal, uiStatus, type Decision } from "@/domain/ecl";
import { fail, getRun, rows, type RunRow, type WsUser } from "../shared";

const initials = (n: string | null) => (n ?? "Komputy").split(/\s+/).slice(0, 2).map((w) => w[0] ?? "").join("").toUpperCase();
const EVENT: Record<Decision, string> = { submit: "submitted", return: "returned", resubmit: "submitted", sign_off: "signed_off", archive: "archived" };

/** Maker/checker (engine runs/review.py): computed → needs_review → returned | signed_off (locked) → archived. */
@Injectable()
export class EclReviewService {
  constructor(private readonly tx: TxService, private readonly outbox: OutboxService, private readonly audit: AuditService) {}

  get(u: WsUser, id: string) {
    return this.tx.run(async (tx) => this.history(tx, u, await getRun(tx, u.tenantId, id)));
  }

  /** Active members who may sign off (ECL reviewer or workspace admin/owner), excluding the maker. */
  reviewers(u: WsUser, id: string) {
    return this.tx.run(async (tx) => {
      const run = await getRun(tx, u.tenantId, id);
      const list = await this.eligible(tx, u.tenantId);
      return list.filter((r) => r.id !== run.createdByUserId).map((r) => ({ ...r, initials: initials(r.name) }));
    });
  }

  private eligible(tx: Tx, tenantId: string, userId?: string) {
    return rows<{ id: string; name: string }>(tx, sql`
      select u.id, u.name from tenant_memberships m join users u on u.id = m.user_id
      left join member_service_roles s on s.membership_id = m.id and s.service = 'ecl'
      where m.tenant_id = ${tenantId} and m.status = 'active' and u.is_active
        and (m.workspace_role in ('owner','admin') or s.role = 'reviewer') ${userId ? sql`and u.id = ${userId}` : sql``}
      order by u.name`);
  }

  comment(u: WsUser, id: string, comment: string) {
    return this.tx.run(async (tx) => {
      const run = await getRun(tx, u.tenantId, id, true);
      await this.event(tx, u, run, "comment", comment);
      return this.history(tx, u, run);
    });
  }

  decide(u: WsUser, id: string, d: Decision, comment?: string | null, reviewerId?: string | null) {
    return this.tx.run(async (tx) => {
      const run = await getRun(tx, u.tenantId, id, true);
      const r = reviewRefusal(d, run.status, run.createdByUserId, u.id);
      if (r) throw fail(r);
      if ((d === "return" || d === "sign_off") && !canApprove(principalOf(u), run.createdByUserId)) throw new AppError(403, "segregation_of_duties", "You can't review or sign off a run you prepared.");
      const now = new Date();
      const set: Partial<typeof eclRuns.$inferInsert> = { status: NEXT[d], reviewStatus: NEXT[d], updatedAt: now };
      if (d === "submit" && reviewerId) {
        if (reviewerId === run.createdByUserId || !(await this.eligible(tx, u.tenantId, reviewerId)).length) throw new AppError(422, "invalid_reviewer", "Pick a reviewer who can sign off ECL runs.");
        set.reviewedByUserId = reviewerId; // shortcut: assigned reviewer shares reviewed_by until sign off; add assigned_reviewer_id if both are needed
      }
      if (d === "return" || d === "sign_off") set.reviewedByUserId = u.id;
      if (d === "sign_off") Object.assign(set, { signedOffAt: now, lockedAt: now });
      await tenantScoped(tx, eclRuns, u.tenantId).update(set, eq(eclRuns.id, id));
      await this.event(tx, u, run, EVENT[d], comment ?? null);
      if (d === "sign_off" && run.supersedesRunId) {
        // the rerun replaces the earlier statutory figure
        const prev = await tenantScoped(tx, eclRuns, u.tenantId).update({ status: "archived", reviewStatus: "archived", updatedAt: now }, and(eq(eclRuns.id, run.supersedesRunId), eq(eclRuns.status, "signed_off"))).returning();
        for (const p of prev) await this.event(tx, u, p, "archived", `Superseded by ${run.name}`);
      }
      await this.notify(tx, u, run, d, comment ?? null, reviewerId ?? null);
      await this.audit.record(tx, { action: `ecl.run.${d}`, entity: "ecl.run", entityId: id, before: { status: run.status }, after: { status: NEXT[d], comment } });
      return this.history(tx, u, { ...run, ...set } as RunRow);
    });
  }

  private async notify(tx: Tx, u: WsUser, run: RunRow, d: Decision, comment: string | null, reviewerId: string | null) {
    const href = `/ecl/runs/${run.id}/summary`;
    const msg: Partial<Record<Decision, { to: string[] | "*reviewers"; title: string; body: string; action: string }>> = {
      submit: { to: reviewerId ? [reviewerId] : "*reviewers", title: `${run.name} is ready for sign off`, body: `Submitted by ${u.name}`, action: "Review" },
      resubmit: { to: run.reviewedByUserId ? [run.reviewedByUserId] : "*reviewers", title: `${run.name} is ready for sign off`, body: `Resubmitted by ${u.name}`, action: "Review" },
      return: { to: [run.createdByUserId], title: `${run.name} was returned`, body: `${u.name}: “${comment ?? ""}”`, action: "Open" },
      sign_off: { to: [run.createdByUserId], title: `${run.name} was signed off`, body: `Signed off by ${u.name}. Figures are locked.`, action: "Open" },
    };
    const m = msg[d];
    if (!m) return;
    await this.outbox.add(tx, { type: "notify.dispatch", payload: { tenantId: u.tenantId, event: "signoff", data: { kind: "runs", userIds: m.to, title: m.title, body: m.body, href, action: m.action, runId: run.id } } });
  }

  private async event(tx: Tx, u: WsUser, run: { id: string }, action: string, comment: string | null) {
    await tenantScoped(tx, eclRunReviewEvents, u.tenantId).insert({ id: newId(), runId: run.id, userId: u.id, action, comment });
  }

  private async history(tx: Tx, u: WsUser, run: RunRow) {
    const ev = await tx.select({ e: eclRunReviewEvents, name: users.name }).from(eclRunReviewEvents).leftJoin(users, eq(users.id, eclRunReviewEvents.userId))
      .where(and(eq(eclRunReviewEvents.tenantId, u.tenantId), eq(eclRunReviewEvents.runId, run.id))).orderBy(asc(eclRunReviewEvents.createdAt));
    const names = await tx.select({ id: users.id, name: users.name }).from(users).where(sql`${users.id} in ${[run.createdByUserId, run.reviewedByUserId ?? ""]}`);
    const nameOf = (id: string | null) => names.find((n) => n.id === id)?.name ?? null;
    return {
      runId: run.id, state: uiStatus(run.status), lockedAt: run.lockedAt?.toISOString() ?? null, signedOffAt: run.signedOffAt?.toISOString() ?? null,
      preparedBy: nameOf(run.createdByUserId) ?? "", preparedById: run.createdByUserId, reviewer: nameOf(run.reviewedByUserId), reviewerId: run.reviewedByUserId,
      canSignOff: !reviewRefusal("sign_off", run.status, run.createdByUserId, u.id),
      events: ev.map(({ e, name }) => ({ id: e.id, action: e.action, comment: e.comment, by: name ?? e.userId, byId: e.userId, initials: initials(name), at: e.createdAt.toISOString() })),
    };
  }
}
