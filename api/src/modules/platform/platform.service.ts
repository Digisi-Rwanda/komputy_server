import { emitRealtime } from "@/core/realtime/realtime.service";
import { Inject, Injectable } from "@nestjs/common";
import { HeadBucketCommand } from "@aws-sdk/client-s3";
import {
  and,
  count,
  countDistinct,
  desc,
  eq,
  gte,
  ilike,
  inArray,
  isNull,
  like,
  lt,
  lte,
  ne,
  or,
  sql,
  sum,
  isNotNull,
  type SQL,
} from "drizzle-orm";
import type IORedis from "ioredis";
import { z } from "zod";
import {
  accessRequests,
  auditLogs,
  eclRuns,
  emailOutbox,
  engineVersions,
  entitlements,
  invitations,
  leaseImportBatches,
  leaseImportRows,
  leaseVersions,
  outbox,
  requestEvents,
  staff,
  supportSessions,
  tenantMemberships,
  tenants,
  twoFactor,
  users,
  workspaceNotes,
  catalog as catalogT,
} from "@/db/schema";
import { ENV, type Env } from "@/core/config/env";
import { AuditService } from "@/core/db/audit";
import { DB, type Db, type Tx } from "@/core/db/db";
import { newId } from "@/core/db/ids";
import { OutboxService } from "@/core/db/outbox";
import { decodeCursor, page } from "@/core/db/pagination";
import { TxService } from "@/core/db/tx";
import { EXPECTED_WORKERS } from "@/core/http/health.controller";
import type { SessionUser } from "@/core/http/context";
import {
  AppError,
  badRequest,
  conflict,
  forbidden,
  notFound,
} from "@/core/http/errors";
import { MailService } from "@/core/mail/mail.service";
import {
  HEARTBEAT_PREFIX,
  VERSION,
  type Heartbeat,
} from "@/core/queue/heartbeat";
import { ALL_QUEUES, QueueService } from "@/core/queue/queues";
import { REDIS } from "@/core/queue/redis";
import { StorageService } from "@/core/storage/storage.service";
import { can } from "@/domain/auth/policy";
import type {
  CatalogDraft,
  ChangeEntitlement,
  AuditQuery,
} from "./platform.dto";
import {
  ago,
  bumpAuthz,
  NAME,
  notifyUsers,
  revokeUserSessions,
  workspaceAdmins,
  type Svc,
} from "./platform.notify";

const LABEL: Record<string, string> = { ecl: "ECL", leases: "Leases" };
// Trial defaults (PA6): ECL 3 runs · 5,000 loans/run; Leases 10 leases · 1 entity; 14 days.
export const TRIAL_LIMITS: Record<Svc, Record<string, number>> = {
  ecl: { runs_month: 3, loans_run: 5000 },
  leases: { active_leases: 10, entities: 1 },
};
const KIND_LABEL: Record<string, string> = {
  quote: "Quote",
  trial: "Trial",
  capacity: "More capacity",
  waitlist: "Waitlist",
  service: "Forwarded",
  access: "Full access",
};
const WAITLIST_NAMES: Record<string, string> = {
  "credit-score": "Credit Score Modeling",
  ifrs17: "IFRS 17 Insurance Contracts",
};
const day = (d: Date | null | undefined) =>
  d ? d.toISOString().slice(0, 10) : undefined;
const short = (d: Date) =>
  d.toLocaleDateString("en-GB", { day: "numeric", month: "short" });
const monthStart = (back = 0) => {
  const n = new Date();
  return new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth() - back, 1));
};
const POLICY_OUT = { ask: "approve", auto: "auto", never: "never" } as const;
const PLATFORM_ACTIONS = or(
  like(auditLogs.action, "platform.%"),
  like(auditLogs.action, "support.%"),
);
type Details = {
  after?: Record<string, unknown>;
  reason?: string;
  before?: unknown;
} | null;

@Injectable()
export class PlatformService {
  constructor(
    private readonly tx: TxService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
    private readonly mail: MailService,
    private readonly queues: QueueService,
    private readonly storage: StorageService,
    @Inject(DB) private readonly db: Db,
    @Inject(REDIS) private readonly redis: IORedis,
    @Inject(ENV) private readonly env: Env,
  ) {}

  /** Staff actions are `platform.<event>`; staff are cross-tenant so every tx runs as system. */
  private staffAudit(
    tx: Tx,
    tenantId: string | null,
    event: string,
    d: {
      detail?: string;
      reason?: string;
      before?: unknown;
      [k: string]: unknown;
    },
  ) {
    const { reason, before, ...after } = d;
    return this.audit.record(tx, {
      action: `platform.${event}`,
      entity: tenantId ? "tenant" : "platform",
      entityId: tenantId,
      tenantId,
      reason,
      before,
      after: { ...after, staff: true },
    });
  }

  private async tenant(tx: Tx, id: string) {
    const [t] = await tx
      .select()
      .from(tenants)
      .where(and(eq(tenants.id, id), isNull(tenants.deletedAt)));
    if (!t) throw notFound("Workspace");
    return t;
  }

  // ---------------- PA2 workspaces ----------------
  async listWorkspaces(ids?: string[]) {
    return this.tx.runAsSystem(async (tx) => {
      const where = ids
        ? and(isNull(tenants.deletedAt), inArray(tenants.id, ids))
        : isNull(tenants.deletedAt);
      const ts = await tx
        .select()
        .from(tenants)
        .where(where)
        .orderBy(desc(tenants.createdAt))
        .limit(500);
      if (!ts.length) return [];
      const tIds = ts.map((t) => t.id),
        month = monthStart();
      const [ents, owners, activity, ams, runs, leases] = await Promise.all([
        tx
          .select()
          .from(entitlements)
          .where(inArray(entitlements.tenantId, tIds)),
        tx
          .select({
            tenantId: tenantMemberships.tenantId,
            name: users.name,
            email: users.email,
          })
          .from(tenantMemberships)
          .innerJoin(users, eq(users.id, tenantMemberships.userId))
          .where(
            and(
              eq(tenantMemberships.workspaceRole, "owner"),
              inArray(tenantMemberships.tenantId, tIds),
            ),
          ),
        tx
          .select({
            tenantId: tenantMemberships.tenantId,
            last: sql<Date | null>`max(${users.lastLoginAt})`,
          })
          .from(tenantMemberships)
          .innerJoin(users, eq(users.id, tenantMemberships.userId))
          .where(inArray(tenantMemberships.tenantId, tIds))
          .groupBy(tenantMemberships.tenantId),
        tx
          .select({ id: users.id, name: users.name })
          .from(staff)
          .innerJoin(users, eq(users.id, staff.userId)),
        // Usage "used" as the engine's /tenants/:id/usage computed it: ECL runs this month, approved (active) leases.
        tx
          .select({ tenantId: eclRuns.tenantId, n: count() })
          .from(eclRuns)
          .where(
            and(
              inArray(eclRuns.tenantId, tIds),
              gte(eclRuns.createdAt, month),
              isNull(eclRuns.deletedAt),
            ),
          )
          .groupBy(eclRuns.tenantId),
        tx
          .select({
            tenantId: leaseVersions.tenantId,
            n: countDistinct(leaseVersions.leaseId),
          })
          .from(leaseVersions)
          .where(
            and(
              inArray(leaseVersions.tenantId, tIds),
              eq(leaseVersions.status, "approved"),
            ),
          )
          .groupBy(leaseVersions.tenantId),
      ]);
      const amName = new Map(ams.map((a) => [a.id, a.name]));
      return ts.map((t) => {
        const mine = ents.filter(
          (e) => e.tenantId === t.id && LABEL[e.service],
        );
        const lastRaw = activity.find((a) => a.tenantId === t.id)?.last ?? null;
        const last = lastRaw ? new Date(lastRaw) : null;
        const trial = mine.find((e) => e.state === "trial");
        const owner = owners.find((o) => o.tenantId === t.id);
        const used = {
          ecl: runs.find((r) => r.tenantId === t.id)?.n ?? 0,
          leases: leases.find((r) => r.tenantId === t.id)?.n ?? 0,
        };
        return {
          id: t.id,
          name: t.name,
          country: t.country ?? "",
          owner: owner?.name ?? "No owner",
          email: owner?.email ?? "",
          services: mine.map(
            (e) =>
              [
                LABEL[e.service],
                t.status === "closing" || t.status === "suspended"
                  ? "suspended"
                  : e.state,
              ] as [string, string],
          ),
          trialEnds: day(trial?.trialEndsAt),
          usage: mine.map((e) => {
            const l = e.limits as Record<string, number>;
            return e.service === "ecl"
              ? ["runs", used.ecl, l.runs_month ?? 0]
              : ["leases", used.leases, l.active_leases ?? 0];
          }) as [string, number, number][],
          last: ago(last),
          am: t.accountManagerId ? amName.get(t.accountManagerId) : undefined,
          inactiveDays: Math.floor(
            (Date.now() - (last ?? t.createdAt).getTime()) / 864e5,
          ),
          paying: t.plan !== "trial" && t.status === "active",
        };
      });
    });
  }

  // ---------------- PA1 overview ----------------
  async overview() {
    const workspaces = await this.listWorkspaces();
    return this.tx.runAsSystem(async (tx) => {
      const [ents, waitlist, [{ openReq }], [{ fresh }], [{ mrr }], history] =
        await Promise.all([
          tx
            .select({
              service: entitlements.service,
              state: entitlements.state,
              n: count(),
            })
            .from(entitlements)
            .innerJoin(tenants, eq(tenants.id, entitlements.tenantId))
            .where(isNull(tenants.deletedAt))
            .groupBy(entitlements.service, entitlements.state),
          tx
            .select({ service: accessRequests.service, n: count() })
            .from(accessRequests)
            .where(eq(accessRequests.kind, "waitlist"))
            .groupBy(accessRequests.service),
          tx
            .select({ openReq: count() })
            .from(accessRequests)
            .where(
              and(
                eq(accessRequests.scope, "platform"),
                inArray(accessRequests.status, [
                  "new",
                  "contacted",
                  "negotiating",
                ]),
              ),
            ),
          tx
            .select({ fresh: count() })
            .from(tenants)
            .where(
              and(
                isNull(tenants.deletedAt),
                gte(tenants.createdAt, monthStart()),
              ),
            ),
          tx
            .select({
              mrr: sql<number>`coalesce(sum(${tenants.mrrCents}),0)::int`,
            })
            .from(tenants)
            .where(
              and(isNull(tenants.deletedAt), eq(tenants.status, "active")),
            ),
          // State per month for the chart: entitlements created by month end, minus nothing (state is today's).
          // shortcut: no entitlement state history table, so past months use today's state of rows that existed then; add history if the chart must be exact.
          tx
            .select({
              m: sql<string>`to_char(date_trunc('month', ${entitlements.createdAt}), 'YYYY-MM')`,
              state: entitlements.state,
              n: count(),
            })
            .from(entitlements)
            .groupBy(sql`1`, entitlements.state),
        ]);
      const soon = workspaces
        .filter(
          (w) =>
            w.trialEnds && (Date.parse(w.trialEnds) - Date.now()) / 864e5 <= 7,
        )
        .sort((a, b) => a.trialEnds!.localeCompare(b.trialEnds!));
      const cnt = (svc: string, state?: string) =>
        ents
          .filter((e) => e.service === svc && (!state || e.state === state))
          .reduce((a, e) => a + e.n, 0);
      const byState = Array.from({ length: 6 }, (_, i) => {
        const end = monthStart(4 - i),
          key = end.toISOString().slice(0, 7);
        const upto = history.filter((h) => h.m < key);
        const s = (st: string[]) =>
          upto.filter((h) => st.includes(h.state)).reduce((a, h) => a + h.n, 0);
        return {
          m: monthStart(5 - i).toLocaleDateString("en-GB", {
            month: "short",
            timeZone: "UTC",
          }),
          trial: s(["trial"]),
          active: s(["active"]),
          suspended: s(["suspended"]),
          expired: s(["expired", "trial-expired"]),
        };
      });
      return {
        stats: [
          ["Workspaces", String(workspaces.length), `+${fresh} this month`, ""],
          [
            "Active trials",
            String(cnt("ecl", "trial") + cnt("leases", "trial")),
            "",
            "",
          ],
          [
            "Trials ending ≤ 7 days",
            String(soon.length),
            "",
            soon.length ? "bg-warning" : "",
          ],
          ["Open requests", String(openReq), "", openReq ? "bg-info" : ""],
          [
            "Paying workspaces",
            String(workspaces.filter((w) => w.paying).length),
            "",
            "",
          ],
          [
            "MRR (manual)",
            `USD ${(mrr / 100).toLocaleString("en-US")}`,
            "",
            "",
          ],
        ] as [string, string, string, string][],
        adoption: (["ecl", "leases"] as const).map(
          (s) =>
            [
              s === "ecl" ? "Expected Credit Loss" : "Lease Accounting",
              cnt(s),
              `Active ${cnt(s, "active")} · Trial ${cnt(s, "trial")}`,
            ] as [string, number, string],
        ),
        waitlist: waitlist
          .filter((w) => w.service && WAITLIST_NAMES[w.service])
          .map((w) => [WAITLIST_NAMES[w.service!], w.n] as [string, number]),
        byState,
        trials: soon,
      };
    });
  }

  // ---------------- PA3 detail ----------------
  async detail(id: string) {
    const [workspace] = await this.listWorkspaces([id]);
    if (!workspace) throw notFound("Workspace");
    return this.tx.runAsSystem(async (tx) => {
      const [[t], ents, notes, members, ss, audit, am, runs] =
        await Promise.all([
          tx.select().from(tenants).where(eq(tenants.id, id)),
          tx.select().from(entitlements).where(eq(entitlements.tenantId, id)),
          tx
            .select({ n: workspaceNotes, author: users.name })
            .from(workspaceNotes)
            .leftJoin(users, eq(users.id, workspaceNotes.authorId))
            .where(eq(workspaceNotes.tenantId, id))
            .orderBy(desc(workspaceNotes.createdAt))
            .limit(50),
          tx
            .select({
              u: users,
              role: tenantMemberships.workspaceRole,
              status: tenantMemberships.status,
              mfa: twoFactor.verified,
            })
            .from(tenantMemberships)
            .innerJoin(users, eq(users.id, tenantMemberships.userId))
            .leftJoin(twoFactor, eq(twoFactor.userId, users.id))
            .where(eq(tenantMemberships.tenantId, id)),
          tx
            .select({ s: supportSessions, staff: users.name })
            .from(supportSessions)
            .innerJoin(users, eq(users.id, supportSessions.staffId))
            .where(eq(supportSessions.tenantId, id))
            .orderBy(desc(supportSessions.createdAt))
            .limit(20),
          this.auditRows(tx, [eq(auditLogs.tenantId, id)], 100),
          tx
            .select({ name: users.name })
            .from(users)
            .where(eq(users.id, sql`${tenantsAm(id)}`)),
          tx
            .select({
              m: sql<string>`to_char(date_trunc('month', ${eclRuns.createdAt}), 'YYYY-MM')`,
              n: count(),
            })
            .from(eclRuns)
            .where(
              and(
                eq(eclRuns.tenantId, id),
                gte(eclRuns.createdAt, monthStart(5)),
                isNull(eclRuns.deletedAt),
              ),
            )
            .groupBy(sql`1`),
        ]);
      const leasesNew = await tx
        .select({
          m: sql<string>`to_char(date_trunc('month', ${leaseVersions.createdAt}), 'YYYY-MM')`,
          n: countDistinct(leaseVersions.leaseId),
        })
        .from(leaseVersions)
        .where(
          and(
            eq(leaseVersions.tenantId, id),
            eq(leaseVersions.status, "approved"),
            gte(leaseVersions.createdAt, monthStart(5)),
          ),
        )
        .groupBy(sql`1`);
      const [ai] = await tx
        .select({ n: count(), cost: sum(leaseImportRows.cost) })
        .from(leaseImportRows)
        .innerJoin(leaseImportBatches, eq(leaseImportBatches.id, leaseImportRows.batchId))
        .where(
          and(
            eq(leaseImportRows.tenantId, id),
            isNotNull(leaseImportRows.model),
            gte(leaseImportBatches.createdAt, monthStart()),
          ),
        );
      return {
        workspace,
        intakeAi: { enabled: !t.intakeAiDisabled, contracts: ai?.n ?? 0, cost: Number(ai?.cost ?? 0) },
        tenant: {
          slug: t.slug,
          plan: t.plan === "trial" ? "Trial" : t.plan,
          createdAt: day(t.createdAt)!,
          status: t.status,
          supportPolicy:
            POLICY_OUT[t.supportPolicy as keyof typeof POLICY_OUT] ?? "approve",
          accountManager: am[0]?.name,
          accountManagerId: t.accountManagerId,
          currency: t.currency,
          engineVersionPin: t.engineVersionPin,
        },
        services: ents
          .filter((e) => e.service === "ecl" || e.service === "leases")
          .map((e) => ({
            service: e.service as Svc,
            state: e.state,
            trialEndsAt: e.trialEndsAt?.toISOString() ?? null,
            startsAt: e.startsAt?.toISOString() ?? null,
            endsAt: e.endsAt?.toISOString() ?? null,
            limits: e.limits as Record<string, number>,
            watermark: e.watermark,
            contractRef: e.contractRef,
            priceNote: e.priceNote,
            clientMessage: e.clientMessage,
          })),
        members: members.map((m) => ({
          id: m.u.id,
          name: m.u.name,
          email: m.u.email,
          role: m.role,
          mfa: Boolean(m.mfa),
          last: ago(m.u.lastLoginAt),
          verified: m.u.isEmailVerified,
          active: m.status === "active" && m.u.isActive,
        })),
        notes: notes.map((n) => ({
          body: n.n.body,
          by: `${n.author ?? "Staff"} · ${short(n.n.createdAt)}`,
        })),
        sessions: ss.map(({ s, staff: name }) => ({
          id: s.id,
          staff: name,
          staffId: s.staffId,
          reason: s.reason,
          minutes: s.minutes,
          status: s.status,
          startsAt: s.startsAt?.toISOString() ?? null,
          endsAt: s.endsAt?.toISOString() ?? null,
          actions: s.actionsLogged,
        })),
        usageSeries: Array.from({ length: 6 }, (_, i) => {
          const m = monthStart(5 - i),
            key = m.toISOString().slice(0, 7);
          return {
            m: m.toLocaleDateString("en-GB", {
              month: "short",
              timeZone: "UTC",
            }),
            runs: runs.find((r) => r.m === key)?.n ?? 0,
            leases: leasesNew.find((r) => r.m === key)?.n ?? 0,
          };
        }),
        requests: await this.leadsIn(tx, id),
        audit,
      };
    });
  }

  // ---------------- PA4 entitlements ----------------
  /** Grant trial · extend · add units · activate · suspend · expire. Sales can only propose (recorded, not applied). */
  async changeEntitlement(
    u: SessionUser,
    tenantId: string,
    input: z.infer<typeof ChangeEntitlement>,
  ) {
    return this.tx.runAsSystem(async (tx) => {
      const t = await this.tenant(tx, tenantId);
      if (!can(u as never, "entitlements.change")) {
        await tx.insert(workspaceNotes).values({
          id: newId(),
          tenantId: t.id,
          authorId: u.id,
          body: `Proposed ${input.kind} for ${NAME[input.service]}: ${input.reason}`,
        });
        await this.staffAudit(tx, t.id, "entitlement_proposed", {
          detail: `${input.service} ${input.kind}`,
          reason: input.reason,
        });
        return { proposed: true };
      }
      const [cur] = await tx
        .select()
        .from(entitlements)
        .where(
          and(
            eq(entitlements.tenantId, t.id),
            eq(entitlements.service, input.service),
          ),
        );
      const now = new Date();
      const patch: Partial<typeof entitlements.$inferInsert> = {
        updatedBy: u.id,
        updatedAt: now,
      };
      const fail = (m: string) => new AppError(422, "entitlement_invalid", m);
      switch (input.kind) {
        case "trial":
          Object.assign(patch, {
            state: "trial",
            trialEndsAt: new Date(now.getTime() + (input.days ?? 14) * 864e5),
            limits: input.limits ?? TRIAL_LIMITS[input.service],
            watermark: input.watermark ?? true,
          });
          break;
        case "extend":
          if (cur?.state !== "trial" && cur?.state !== "trial-expired")
            throw fail("Only trials can be extended.");
          Object.assign(patch, {
            state: "trial",
            trialEndsAt: new Date(
              Math.max(cur.trialEndsAt?.getTime() ?? 0, now.getTime()) +
                (input.days ?? 7) * 864e5,
            ),
          });
          break;
        case "units":
          if (cur?.state !== "active" && cur?.state !== "trial")
            throw fail("Add units to an active service or a running trial.");
          Object.assign(patch, {
            limits: { ...(cur.limits as object), ...input.limits },
          });
          break;
        case "activate":
          if (
            !input.startsAt ||
            !input.endsAt ||
            input.endsAt <= input.startsAt
          )
            throw fail("Give a contract start and end date.");
          Object.assign(patch, {
            state: "active",
            startsAt: new Date(input.startsAt),
            endsAt: new Date(`${input.endsAt}T23:59:59Z`),
            trialEndsAt: null,
            limits: input.limits ?? cur?.limits ?? TRIAL_LIMITS[input.service],
            watermark: false,
            contractRef: input.contractRef ?? null,
            priceNote: input.priceNote ?? null,
            clientMessage: null,
          });
          break;
        case "suspend":
        case "expire":
          if (!cur) throw fail("This service isn't enabled.");
          Object.assign(patch, {
            state: input.kind === "suspend" ? "suspended" : "expired",
            clientMessage: input.clientMessage ?? null,
          });
      }
      if (cur)
        await tx
          .update(entitlements)
          .set(patch)
          .where(eq(entitlements.id, cur.id));
      else
        await tx.insert(entitlements).values({
          id: newId(),
          tenantId: t.id,
          service: input.service,
          state: "trial",
          limits: {},
          ...patch,
        } as typeof entitlements.$inferInsert);
      if (input.kind === "activate" && t.status === "trial")
        await tx
          .update(tenants)
          .set({ status: "active", plan: "growth", updatedAt: now })
          .where(eq(tenants.id, t.id));
      if (input.linkedRequest) {
        await tx
          .update(accessRequests)
          .set({ status: "won", updatedAt: now })
          .where(
            and(
              eq(accessRequests.id, input.linkedRequest),
              eq(accessRequests.scope, "platform"),
            ),
          );
        await tx.insert(requestEvents).values({
          id: newId(),
          requestId: input.linkedRequest,
          actorId: u.id,
          kind: "moved",
          note: `Won · ${input.kind} ${NAME[input.service]}`,
        });
      }
      await bumpAuthz(tx, t.id);
      const verb = {
        trial: "trial started",
        extend: "trial extended",
        units: "capacity updated",
        activate: "is now active",
        suspend: "was suspended",
        expire: "has ended",
      }[input.kind];
      const stop = input.kind === "suspend" || input.kind === "expire";
      const facts = [
        patch.endsAt &&
          `Until ${(patch.endsAt as Date).toISOString().slice(0, 10)}`,
        patch.trialEndsAt &&
          `Trial ends ${(patch.trialEndsAt as Date).toISOString().slice(0, 10)}`,
        input.contractRef && `Ref ${input.contractRef}`,
      ]
        .filter(Boolean)
        .join(" · ");
      await notifyUsers(
        tx,
        this.mail,
        t.id,
        await workspaceAdmins(tx, t.id),
        {
          kind: "access",
          title: `${NAME[input.service]} ${verb}`,
          href: "/admin/plan",
          body: stop
            ? (input.clientMessage ??
              "Your data stays available view only. Contact your account manager to continue.")
            : `Changes to ${t.name} apply straight away.${facts ? ` ${facts}` : ""}`,
        },
        this.env.APP_URL,
      );
      await this.staffAudit(tx, t.id, `entitlement_${input.kind}`, {
        detail: `${NAME[input.service]}${input.days ? ` +${input.days} d` : ""}`,
        reason: input.reason,
        before: cur?.state ?? "none",
      });
      return { proposed: false };
    });
  }

  /** PA3 whole-workspace suspend / reactivate. Members are locked out; data is kept. */
  async setIntakeAi(tenantId: string, enabled: boolean, reason: string) {
    return this.tx.runAsSystem(async (tx) => {
      const t = await this.tenant(tx, tenantId);
      await tx.update(tenants).set({ intakeAiDisabled: !enabled, updatedAt: new Date() }).where(eq(tenants.id, t.id));
      await this.staffAudit(tx, t.id, enabled ? "intake_ai_enabled" : "intake_ai_disabled", { reason, before: !t.intakeAiDisabled });
      return { ok: true as const };
    });
  }

  async setWorkspaceStatus(tenantId: string, suspend: boolean, reason: string) {
    return this.tx.runAsSystem(async (tx) => {
      const t = await this.tenant(tx, tenantId);
      if (t.status === "closing")
        throw conflict("This workspace is closing; cancel the closure first.");
      if (suspend === (t.status === "suspended"))
        throw conflict(
          suspend ? "Already suspended." : "This workspace isn't suspended.",
        );
      const [paid] = await tx
        .select({ id: entitlements.id })
        .from(entitlements)
        .where(
          and(
            eq(entitlements.tenantId, t.id),
            eq(entitlements.state, "active"),
          ),
        )
        .limit(1);
      const status = suspend ? "suspended" : paid ? "active" : "trial";
      await tx
        .update(tenants)
        .set({ status, updatedAt: new Date() })
        .where(eq(tenants.id, t.id));
      await bumpAuthz(tx, t.id);
      const [owner] = (await workspaceAdmins(tx, t.id)).slice(0, 1);
      if (owner)
        await notifyUsers(
          tx,
          this.mail,
          t.id,
          [owner],
          {
            kind: "access",
            title: suspend
              ? `${t.name} was suspended`
              : `${t.name} is active again`,
            href: "/select-workspace",
            body: suspend
              ? "Members can't open the workspace for now. Your data is kept safely. Contact your account manager to restore access."
              : "Everyone can sign in and work as before.",
          },
          this.env.APP_URL,
        );
      await this.staffAudit(
        tx,
        t.id,
        suspend ? "workspace_suspended" : "workspace_reactivated",
        { reason, before: t.status },
      );
      return { status };
    });
  }

  /** PA2 "Create workspace": tenant + owner invite (+ optional 14-day trials, provisionWorkspace defaults). */
  async createWorkspace(
    u: SessionUser,
    input: {
      name: string;
      ownerEmail: string;
      country: string;
      services: Svc[];
    },
  ) {
    return this.tx.runAsSystem(async (tx) => {
      const id = newId(),
        invId = newId(),
        email = input.ownerEmail.toLowerCase();
      const slug = `${input.name
        .toLowerCase()
        .normalize("NFKD")
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "")
        .slice(0, 30)}-${id.slice(-5).toLowerCase()}`;
      await tx.insert(tenants).values({
        id,
        name: input.name,
        slug,
        legalName: input.name,
        country: input.country,
        plan: "trial",
        status: "trial",
        allowedDomains: [email.split("@")[1]],
      });
      const ends = new Date(Date.now() + 14 * 864e5);
      for (const svc of input.services)
        await tx.insert(entitlements).values({
          id: newId(),
          tenantId: id,
          service: svc,
          state: "trial",
          trialEndsAt: ends,
          limits: TRIAL_LIMITS[svc],
          watermark: true,
          updatedBy: u.id,
        });
      // shortcut: token-less invite (accepted by id at /invite/:id like the original); N1's invite flow may add tokenHash.
      await tx.insert(invitations).values({
        id: invId,
        tenantId: id,
        email,
        invitedByUserId: u.id,
        role: "administrator",
        workspaceRole: "owner",
        serviceRoles: { ecl: "reviewer", leases: "reviewer" },
        status: "pending",
        expiresAt: new Date(Date.now() + 14 * 864e5),
      });
      await this.mail.queue(tx, {
        to: email,
        template: "auth.invite",
        data: {
          inviter: `${u.name} at Komputy`,
          workspace: input.name,
          url: new URL(`/invite/${invId}`, this.env.APP_URL).toString(),
        },
      });
      await this.staffAudit(tx, id, "workspace_created", {
        detail: input.name,
        reason: `Owner invite to ${email}`,
      });
      return { id };
    });
  }

  async setAccountManager(tenantId: string, userId: string | null) {
    return this.tx.runAsSystem(async (tx) => {
      await this.tenant(tx, tenantId);
      if (userId) {
        const [s] = await tx
          .select()
          .from(staff)
          .where(eq(staff.userId, userId));
        if (!s) throw badRequest("Account managers must be Komputy staff.");
      }
      await tx
        .update(tenants)
        .set({ accountManagerId: userId, updatedAt: new Date() })
        .where(eq(tenants.id, tenantId));
      await this.staffAudit(tx, tenantId, "account_manager_set", {
        detail: userId ?? "unassigned",
      });
      return { ok: true as const };
    });
  }

  async addNote(u: SessionUser, tenantId: string, body: string) {
    return this.tx.runAsSystem(async (tx) => {
      await this.tenant(tx, tenantId);
      const id = newId();
      await tx
        .insert(workspaceNotes)
        .values({ id, tenantId, authorId: u.id, body });
      return { id };
    });
  }

  /** Purge tenant (step up): every tenant row in Nest, then platform.purge_tenant (Python) for the S3 prefix. */
  async purgeTenant(
    u: SessionUser,
    tenantId: string,
    confirm: string,
    reason: string,
  ) {
    return this.tx.runAsSystem(async (tx) => {
      const [t] = await tx
        .select()
        .from(tenants)
        .where(eq(tenants.id, tenantId));
      if (!t) throw notFound("Workspace");
      if (confirm !== t.slug)
        throw new AppError(
          422,
          "confirm_mismatch",
          "Type the workspace slug to confirm.",
        );
      const tables =
        (await tx.execute(sql`select table_name from information_schema.columns where table_schema = current_schema() and column_name = 'tenant_id'
        and table_name not in ('audit_logs','outbox','tenants')`)) as unknown as
          { rows?: { table_name: string }[] } | { table_name: string }[];
      let pending = (Array.isArray(tables) ? tables : (tables.rows ?? [])).map(
        (r) => r.table_name,
      );
      let rows = 0;
      // FK order is unknown here: delete what we can per pass (savepoint each), repeat until nothing is left.
      for (let pass = 0; pending.length && pass < 8; pass++) {
        const left: string[] = [];
        for (const table of pending) {
          try {
            rows += await tx.transaction(
              async (sp) =>
                (
                  (await sp.execute(
                    sql`delete from ${sql.identifier(table)} where tenant_id = ${tenantId}`,
                  )) as unknown as { rowCount?: number }
                ).rowCount ?? 0,
            );
          } catch {
            left.push(table);
          }
        }
        if (left.length === pending.length)
          throw new AppError(
            500,
            "purge_blocked",
            `Could not purge: ${left.join(", ")}`,
          );
        pending = left;
      }
      // Tenant row stays (soft-deleted) so the audit trail and the Python purge keep their reference; audit_logs is append-only.
      await tx
        .update(tenants)
        .set({
          status: "closed",
          deletedAt: t.deletedAt ?? new Date(),
          updatedAt: new Date(),
        })
        .where(eq(tenants.id, tenantId));
      await this.outbox.add(tx, {
        type: "platform.purge_tenant",
        payload: { tenantId, requestedBy: u.id },
      });
      await this.staffAudit(tx, tenantId, "tenant_purged", {
        detail: `${t.name} · ${rows} rows`,
        reason,
      });
      return { ok: true as const };
    });
  }

  // ---------------- PA5 requests pipeline ----------------
  private async leadsIn(tx: Tx, tenantId?: string) {
    const rows = await tx
      .select({ r: accessRequests, assignee: users.name })
      .from(accessRequests)
      .leftJoin(users, eq(users.id, accessRequests.assigneeId))
      .where(
        tenantId
          ? and(
              eq(accessRequests.scope, "platform"),
              eq(accessRequests.tenantId, tenantId),
            )
          : eq(accessRequests.scope, "platform"),
      )
      .orderBy(desc(accessRequests.createdAt))
      .limit(300);
    const events = rows.length
      ? await tx
          .select({ e: requestEvents, actor: users.name })
          .from(requestEvents)
          .leftJoin(users, eq(users.id, requestEvents.actorId))
          .where(
            inArray(
              requestEvents.requestId,
              rows.map((r) => r.r.id),
            ),
          )
          .orderBy(requestEvents.createdAt)
      : [];
    return rows.map(({ r, assignee }) => {
      const d = r.details as Record<string, unknown>;
      return {
        id: r.id,
        code: r.code,
        stage: r.status,
        type: (d.type as string | undefined) ?? KIND_LABEL[r.kind] ?? "Quote",
        company: String(d.company ?? "Unknown"),
        services: (d.services as string[] | undefined) ?? [r.service ?? "None"],
        size: String(d.size ?? ""),
        source: r.source ?? "Unknown",
        age: ago(r.createdAt).replace(" ago", ""),
        assignee: assignee ?? undefined,
        assigneeId: r.assigneeId ?? undefined,
        workspace: r.tenantId ?? undefined,
        contact: d.contact as string | undefined,
        message: d.message as string | undefined,
        timeline: events
          .filter((e) => e.e.requestId === r.id)
          .map(
            (e) =>
              `${e.e.note ?? e.e.kind}${e.actor ? ` · ${e.actor}` : ""} · ${short(e.e.createdAt)}`,
          ),
      };
    });
  }
  leads() {
    return this.tx.runAsSystem((tx) => this.leadsIn(tx));
  }

  async updateLead(
    u: SessionUser,
    id: string,
    input: { stage?: string; note?: string; assigneeId?: string | null },
  ) {
    return this.tx.runAsSystem(async (tx) => {
      const [r] = await tx
        .select()
        .from(accessRequests)
        .where(
          and(eq(accessRequests.id, id), eq(accessRequests.scope, "platform")),
        );
      if (!r) throw notFound("Request");
      if (input.assigneeId) {
        const [s] = await tx
          .select()
          .from(staff)
          .where(eq(staff.userId, input.assigneeId));
        if (!s) throw badRequest("Assignees must be Komputy staff.");
      }
      await tx
        .update(accessRequests)
        .set({
          ...(input.stage && { status: input.stage }),
          ...(input.assigneeId !== undefined && {
            assigneeId: input.assigneeId,
          }),
          updatedAt: new Date(),
        })
        .where(eq(accessRequests.id, r.id));
      if (input.stage)
        await tx.insert(requestEvents).values({
          id: newId(),
          requestId: r.id,
          actorId: u.id,
          kind: "moved",
          note: `Moved to ${input.stage}`,
        });
      if (input.note)
        await tx.insert(requestEvents).values({
          id: newId(),
          requestId: r.id,
          actorId: u.id,
          kind: "note",
          note: input.note,
        });
      if (input.stage)
        await this.staffAudit(tx, r.tenantId, "request_moved", {
          detail: `${r.code} → ${input.stage}`,
        });
      return { ok: true as const };
    });
  }

  // ---------------- PA7 users + staff ----------------
  async people() {
    return this.tx.runAsSystem(async (tx) => {
      const [us, ms, st, mfa] = await Promise.all([
        tx
          .select()
          .from(users)
          .where(isNull(users.deletedAt))
          .orderBy(sql`${users.lastLoginAt} desc nulls last`)
          .limit(500),
        tx
          .select({
            userId: tenantMemberships.userId,
            role: tenantMemberships.workspaceRole,
            tenant: tenants.name,
          })
          .from(tenantMemberships)
          .innerJoin(tenants, eq(tenants.id, tenantMemberships.tenantId))
          .where(isNull(tenants.deletedAt)),
        tx.select().from(staff),
        tx
          .select({ userId: twoFactor.userId })
          .from(twoFactor)
          .where(eq(twoFactor.verified, true)),
      ]);
      const role = new Map(st.map((s) => [s.userId, s.role])),
        hasMfa = new Set(mfa.map((m) => m.userId));
      const cap = (s: string) => s[0].toUpperCase() + s.slice(1);
      return {
        people: us
          .filter((u) => !role.has(u.id))
          .map((u) => ({
            id: u.id,
            name: u.name,
            email: u.email,
            ws: ms
              .filter((m) => m.userId === u.id)
              .map((m) => `${m.tenant} · ${cap(m.role)}`),
            mfa: hasMfa.has(u.id),
            last: ago(u.lastLoginAt),
            status: (u.isActive ? "active" : "disabled") as
              "active" | "disabled",
          })),
        staff: us
          .filter((u) => role.has(u.id))
          .map(
            (u) =>
              [u.id, u.name, u.email, role.get(u.id)!] as [
                string,
                string,
                string,
                string,
              ],
          ),
      };
    });
  }

  async setStaffRole(u: SessionUser, userId: string, role: string) {
    if (userId === u.id) throw forbidden("You can't change your own role.");
    return this.tx.runAsSystem(async (tx) => {
      const r = await tx
        .update(staff)
        .set({ role })
        .where(eq(staff.userId, userId))
        .returning({ id: staff.userId });
      if (!r.length) throw notFound("Staff member");
      await revokeUserSessions(tx, userId, "role_changed"); // role is in the access token: force a fresh sign-in
      await this.staffAudit(tx, null, "staff_role_changed", {
        detail: `${userId} → ${role}`,
      });
      return { ok: true as const };
    });
  }

  /** Adds an existing login to staff. shortcut: no staff invite flow (original had none either); create the login first. */
  async addStaff(email: string, role: string) {
    return this.tx.runAsSystem(async (tx) => {
      const [usr] = await tx
        .select()
        .from(users)
        .where(
          and(eq(users.email, email.toLowerCase()), isNull(users.deletedAt)),
        );
      if (!usr) throw notFound("User");
      await tx
        .insert(staff)
        .values({ userId: usr.id, role })
        .onConflictDoUpdate({ target: staff.userId, set: { role } });
      await revokeUserSessions(tx, usr.id, "role_changed");
      await this.staffAudit(tx, null, "staff_added", {
        detail: `${email} → ${role}`,
      });
      return { id: usr.id };
    });
  }

  async removeStaff(u: SessionUser, userId: string) {
    if (userId === u.id) throw forbidden("You can't remove yourself.");
    return this.tx.runAsSystem(async (tx) => {
      const r = await tx
        .delete(staff)
        .where(eq(staff.userId, userId))
        .returning({ id: staff.userId });
      if (!r.length) throw notFound("Staff member");
      await revokeUserSessions(tx, userId, "role_changed");
      await this.staffAudit(tx, null, "staff_removed", { detail: userId });
      return { ok: true as const };
    });
  }

  async setUserActive(
    u: SessionUser,
    userId: string,
    active: boolean,
    reason: string,
  ) {
    if (userId === u.id) throw forbidden("You can't disable yourself.");
    return this.tx.runAsSystem(async (tx) => {
      const r = await tx
        .update(users)
        .set({ isActive: active, updatedAt: new Date() })
        .where(eq(users.id, userId))
        .returning({ id: users.id });
      if (!r.length) throw notFound("User");
      if (!active) await revokeUserSessions(tx, userId, "disabled_by_staff");
      await this.staffAudit(
        tx,
        null,
        active ? "user_enabled" : "user_disabled",
        { detail: userId, reason },
      );
      return { ok: true as const };
    });
  }

  /** "Reset MFA (requires verification note)": removes the authenticator so the person enrols again. */
  async resetMfa(userId: string, note: string) {
    return this.tx.runAsSystem(async (tx) => {
      const [usr] = await tx
        .select({ id: users.id, email: users.email })
        .from(users)
        .where(eq(users.id, userId));
      if (!usr) throw notFound("User");
      await tx.delete(twoFactor).where(eq(twoFactor.userId, userId));
      await revokeUserSessions(tx, userId, "mfa_reset");
      await this.mail.queue(tx, {
        to: usr.email,
        template: "auth.security",
        data: {
          subject: "Your two-factor authentication was reset",
          message:
            "Komputy Support reset your authenticator after verifying your identity. Set it up again the next time you sign in. If you did not ask for this, contact support immediately.",
        },
      });
      await this.staffAudit(tx, null, "mfa_reset", {
        detail: usr.email,
        reason: note,
      });
      return { ok: true as const };
    });
  }

  // ---------------- PA6 catalog ----------------
  async getCatalog() {
    const [c] = await this.db
      .select()
      .from(catalogT)
      .where(eq(catalogT.id, "main"));
    return {
      draft: (c?.draft as z.infer<typeof CatalogDraft>) ?? null,
      published: (c?.published as z.infer<typeof CatalogDraft>) ?? null,
      publishedAt: c?.publishedAt?.toISOString() ?? null,
      publishedBy: c?.publishedBy ?? null,
    };
  }

  async saveCatalog(
    u: SessionUser,
    draft: z.infer<typeof CatalogDraft>,
    publish: boolean,
  ) {
    if (draft.packages.filter((x) => x.featured).length > 1)
      throw new AppError(
        422,
        "catalog_invalid",
        "Only one package can be marked Most popular.",
      );
    await this.tx.runAsSystem(async (tx) => {
      const now = new Date();
      // First save also seeds `published` (original behaviour), so /pricing is never empty.
      await tx
        .insert(catalogT)
        .values({
          id: "main",
          draft,
          published: draft,
          publishedAt: now,
          publishedBy: u.id,
        })
        .onConflictDoUpdate({
          target: catalogT.id,
          set: {
            draft,
            ...(publish && {
              published: draft,
              publishedAt: now,
              publishedBy: u.id,
            }),
            updatedAt: now,
          },
        });
      if (publish)
        await this.staffAudit(tx, null, "catalog_published", {
          detail: `${draft.packages.length} packages`,
        });
    });
    return this.getCatalog();
  }

  // ---------------- PA9 support (staff side) ----------------
  async requestSupport(
    u: SessionUser,
    tenantId: string,
    reason: string,
    minutes: number,
  ) {
    return this.tx.runAsSystem(async (tx) => {
      const t = await this.tenant(tx, tenantId);
      if (t.supportPolicy === "never")
        throw forbidden("This workspace doesn't allow support access.");
      const [open] = await tx
        .select({ id: supportSessions.id })
        .from(supportSessions)
        .where(
          and(
            eq(supportSessions.tenantId, t.id),
            eq(supportSessions.staffId, u.id),
            inArray(supportSessions.status, ["requested", "active"]),
          ),
        );
      if (open)
        throw conflict("You already have a pending or active session here.");
      const auto = t.supportPolicy === "auto" && minutes <= 60,
        now = new Date(),
        id = newId();
      await tx.insert(supportSessions).values({
        id,
        tenantId: t.id,
        staffId: u.id,
        reason,
        minutes,
        status: auto ? "active" : "requested",
        ...(auto && {
          startsAt: now,
          endsAt: new Date(now.getTime() + minutes * 6e4),
          decidedAt: now,
        }),
      });
      if (!auto)
        await notifyUsers(
          tx,
          this.mail,
          t.id,
          await workspaceAdmins(tx, t.id),
          {
            kind: "security",
            title: `${u.name} (Komputy Support) requests access`,
            body: `${reason} · ${minutes} min. Nothing happens unless an administrator approves.`,
            href: "/admin/security",
            action: "Review",
          },
          this.env.APP_URL,
        );
      await this.staffAudit(tx, t.id, "support_requested", {
        detail: `${minutes} min`,
        reason,
        auto,
      });
      return { id, status: auto ? "active" : "requested" };
    });
  }

  async endMySupport(u: SessionUser, tenantId: string) {
    return this.tx.runAsSystem(async (tx) => {
      const rows = await tx
        .update(supportSessions)
        .set({
          status: sql`case when ${supportSessions.status} = 'requested' then 'cancelled' else 'ended' end`,
          endedBy: u.id,
          endsAt: new Date(),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(supportSessions.tenantId, tenantId),
            eq(supportSessions.staffId, u.id),
            inArray(supportSessions.status, ["requested", "active"]),
          ),
        )
        .returning({ id: supportSessions.id });
      if (!rows.length) throw notFound("Open session");
      await bumpAuthz(tx, tenantId);
      await this.staffAudit(tx, tenantId, "support_ended", {});
      return { ok: true as const };
    });
  }

  // ---------------- PA9 support (client admin side) ----------------
  /** Client admin approves / denies a pending request, or ends a live session early. Runs in the admin's tenant (RLS). */
  async decideSupport(
    u: SessionUser,
    id: string,
    decision: "approve" | "deny" | "end",
    note?: string,
  ) {
    if (!u.tenantId) throw forbidden();
    let staffId = "";
    const out = await this.tx.run(async (tx) => {
      const [s] = await tx
        .select()
        .from(supportSessions)
        .where(
          and(
            eq(supportSessions.id, id),
            eq(supportSessions.tenantId, u.tenantId!),
          ),
        );
      if (s) staffId = s.staffId;
      if (!s) throw notFound("Support request");
      const now = new Date();
      if (decision === "end") {
        if (s.status !== "active") throw conflict("This session isn't active.");
        await tx
          .update(supportSessions)
          .set({ status: "ended", endedBy: u.id, endsAt: now, updatedAt: now })
          .where(eq(supportSessions.id, id));
      } else {
        if (s.status !== "requested")
          throw conflict("This request was already handled.");
        await tx
          .update(supportSessions)
          .set(
            decision === "approve"
              ? {
                  status: "active",
                  decidedBy: u.id,
                  decidedAt: now,
                  startsAt: now,
                  endsAt: new Date(now.getTime() + s.minutes * 6e4),
                  updatedAt: now,
                }
              : {
                  status: "denied",
                  decidedBy: u.id,
                  decidedAt: now,
                  updatedAt: now,
                },
          )
          .where(eq(supportSessions.id, id));
      }
      await bumpAuthz(tx, s.tenantId);
      const [st] = await tx
        .select({ id: users.id, email: users.email })
        .from(users)
        .where(eq(users.id, s.staffId));
      if (st)
        await notifyUsers(
          tx,
          this.mail,
          s.tenantId,
          [st],
          {
            kind: "security",
            href: `/platform/workspaces/${s.tenantId}/support`,
            email: decision !== "end",
            title:
              decision === "approve"
                ? "Support access approved"
                : decision === "deny"
                  ? "Support access denied"
                  : "Support session ended by the client",
            body:
              decision === "approve"
                ? `${s.minutes} minutes of view only access, starting now.${note ? ` “${note}”` : ""}`
                : (note ?? `by ${u.name}`),
          },
          this.env.APP_URL,
        );
      await this.audit.record(tx, {
        action: `support.${decision === "approve" ? "approved" : decision === "deny" ? "denied" : "ended"}`,
        entity: "support_session",
        entityId: id,
        reason: note,
      });
      return {
        status:
          decision === "approve"
            ? "active"
            : decision === "deny"
              ? "denied"
              : "ended",
      };
    });
    // Tells the requesting staff's console to refetch the workspace (replaces polling).
    await emitRealtime(this.redis, { userId: staffId }, "platform.support.updated", { tenantId: u.tenantId, id, status: out.status }).catch(() => null);
    return out;
  }

  // ---------------- PA8.1 engines ----------------
  async engines() {
    const [rows, pins] = await Promise.all([
      this.db
        .select()
        .from(engineVersions)
        .orderBy(desc(engineVersions.createdAt)),
      this.db
        .select({ pin: tenants.engineVersionPin, n: count() })
        .from(tenants)
        .where(
          and(
            isNull(tenants.deletedAt),
            sql`${tenants.engineVersionPin} is not null`,
          ),
        )
        .groupBy(tenants.engineVersionPin),
    ]);
    const unpinned = (
      await this.db
        .select({ n: count() })
        .from(tenants)
        .where(and(isNull(tenants.deletedAt), isNull(tenants.engineVersionPin)))
    )[0].n;
    const cur = (svc: string) =>
      rows.find(
        (r) => r.service === svc && (r.isCurrent || r.status === "promoted"),
      );
    return {
      running: {
        ecl: cur("ecl")?.version ?? null,
        leases: cur("leases")?.version ?? null,
      },
      versions: rows.map((r) => {
        const isDefault = r.isCurrent || r.status === "promoted";
        const pinned =
          pins.find(
            (p) => p.pin === r.version || p.pin === `${r.service}@${r.version}`,
          )?.n ?? 0;
        return {
          id: r.id,
          svc: LABEL[r.service] ?? r.service,
          service: r.service as Svc,
          v: r.version,
          status: isDefault
            ? "Default"
            : r.status === "retired"
              ? "Retired"
              : pinned
                ? "Pinned"
                : "Candidate",
          released: (r.releaseDate
            ? new Date(r.releaseDate)
            : r.createdAt
          ).toLocaleDateString("en-GB", {
            day: "numeric",
            month: "short",
            year: "numeric",
            timeZone: "UTC",
          }),
          ws: pinned + (isDefault ? unpinned : 0),
          notes: [
            ...(Array.isArray(r.changelog) ? (r.changelog as string[]) : []),
            ...(r.notes ? [r.notes] : []),
          ],
        };
      }),
    };
  }

  /** Promote (step up): one default per service; new runs use it unless the workspace is pinned. */
  async promote(u: SessionUser, service: Svc, version: string) {
    return this.tx.runAsSystem(async (tx) => {
      const [row] = await tx
        .select()
        .from(engineVersions)
        .where(
          and(
            eq(engineVersions.service, service),
            eq(engineVersions.version, version),
          ),
        );
      if (!row) throw notFound("Engine version");
      if (row.status === "retired")
        throw conflict("Retired versions can't be promoted.");
      await tx
        .update(engineVersions)
        .set({ status: "available", isCurrent: false, updatedAt: new Date() })
        .where(
          and(
            eq(engineVersions.service, service),
            ne(engineVersions.id, row.id),
            or(
              eq(engineVersions.status, "promoted"),
              eq(engineVersions.isCurrent, true),
            ),
          ),
        );
      await tx
        .update(engineVersions)
        .set({
          status: "promoted",
          isCurrent: true,
          promotedAt: new Date(),
          promotedBy: u.id,
          updatedAt: new Date(),
        })
        .where(eq(engineVersions.id, row.id));
      await this.staffAudit(tx, null, "engine_promoted", {
        detail: `${service}@${version}`,
      });
      return { ok: true as const };
    });
  }

  // ---------------- PA8.2 health ----------------
  async health() {
    const timed = async (fn: () => Promise<unknown>) => {
      const t = Date.now();
      try {
        await fn();
        return { ok: true, ms: Date.now() - t };
      } catch {
        return { ok: false, ms: Date.now() - t };
      }
    };
    const [dbc, rc, s3] = await Promise.all([
      timed(() => this.db.execute(sql`select 1`)),
      timed(() => this.redis.ping()),
      timed(() =>
        this.storage.s3.send(
          new HeadBucketCommand({ Bucket: this.storage.bucket }),
        ),
      ),
    ]);
    const keys = await this.redis
      .keys(`${HEARTBEAT_PREFIX}*`)
      .catch(() => [] as string[]);
    const beats = (
      await Promise.all(keys.map((k) => this.redis.get(k).catch(() => null)))
    ).flatMap((v) => (v ? [JSON.parse(v) as Heartbeat] : []));
    const workers = Object.fromEntries(
      EXPECTED_WORKERS.map((n) => {
        const hb = beats.find((b) => b.name === n);
        return [
          n,
          hb
            ? { status: "up", version: hb.version, at: hb.at }
            : { status: "down" },
        ];
      }),
    );
    const queues = Object.fromEntries(
      await Promise.all(
        ALL_QUEUES.map(
          async (q) =>
            [
              q,
              await this.queues
                .get(q)
                .getJobCounts("waiting", "active", "delayed", "failed")
                .catch(() => null),
            ] as const,
        ),
      ),
    );
    const [[{ unsent }], [{ pending }], [{ dead }]] = await Promise.all([
      this.tx.runAsSystem((tx) =>
        tx
          .select({ unsent: count() })
          .from(outbox)
          .where(isNull(outbox.sentAt)),
      ),
      this.db
        .select({ pending: count() })
        .from(emailOutbox)
        .where(eq(emailOutbox.status, "pending")),
      this.db
        .select({ dead: count() })
        .from(emailOutbox)
        .where(
          and(
            eq(emailOutbox.status, "failed"),
            gte(emailOutbox.dispatchAttempts, 5),
          ),
        ),
    ]).catch(() => [[{ unsent: -1 }], [{ pending: -1 }], [{ dead: -1 }]] as [[{ unsent: number }], [{ pending: number }], [{ dead: number }]]);
    const up = Object.values(workers).filter((w) => w.status === "up").length;
    const depth = Object.values(queues).reduce(
      (a, c) => a + (c ? (c.waiting ?? 0) + (c.delayed ?? 0) : 0),
      0,
    );
    const failed = Object.values(queues).reduce(
      (a, c) => a + (c?.failed ?? 0),
      0,
    );
    const row = (
      k: string,
      ok: boolean,
      v: string,
      warn = false,
    ): [string, string, string] => [
      k,
      v,
      !ok ? "negative" : warn ? "warning" : "positive",
    ];
    const infraDown = !dbc.ok || !rc.ok || !s3.ok;
    const rows = [
        row("API", true, `Normal · ${VERSION}`),
        row("Database", dbc.ok, dbc.ok ? `Normal · ${dbc.ms} ms` : "Down"),
        row("Redis", rc.ok, rc.ok ? `Normal · ${rc.ms} ms` : "Down"),
        row("Storage", s3.ok, s3.ok ? `Normal · ${s3.ms} ms` : "Down"),
        row(
          "Workers",
          up > 0,
          `${up} / ${EXPECTED_WORKERS.length}`,
          up < EXPECTED_WORKERS.length,
        ),
        row(
          "Queue depth",
          true,
          `${depth}${failed ? ` · ${failed} failed` : ""}`,
          depth > 100 || failed > 0,
        ),
        row("Outbox", unsent >= 0, `${unsent} unsent`, unsent > 50),
        row(
          "Email outbox",
          pending >= 0,
          `${pending} pending · ${dead} dead letter`,
          dead > 0,
        ),
      ];
    return {
      status: infraDown
        ? "down"
        : up < EXPECTED_WORKERS.length
          ? "degraded"
          : "ok",
      version: VERSION,
      rows,
      latency: await this.latency(),
      incidents: await this.incidents(rows).catch(() => []),
      workers,
      queues: queues as Record<string, Record<string, number> | null>,
    };
  }

  /** p50/p95 (ms) per UTC hour, last 24 hours, from the samples main.ts records. */
  private async latency() {
    const out: { h: string; p50: number | null; p95: number | null }[] = [];
    for (let i = 23; i >= 0; i--) {
      const key = new Date(Date.now() - i * 36e5).toISOString().slice(0, 13);
      const v = (await this.redis.lrange(`lat:${key}`, 0, -1).catch(() => [] as string[])).map(Number).sort((a, b) => a - b);
      const q = (p: number) => (v.length ? v[Math.min(v.length - 1, Math.floor(p * v.length))] : null);
      out.push({ h: `${key.slice(11)}:00`, p50: q(0.5), p95: q(0.95) });
    }
    return out;
  }

  /** Incidents = a probe going bad until it recovers, tracked from the health checks themselves (Redis, 50 kept). */
  private async incidents(rows: [string, string, string][]) {
    const now = new Date().toISOString();
    for (const [name, value, tone] of rows) {
      const open = `health:open:${name}`;
      if (tone === "negative") await this.redis.set(open, JSON.stringify({ at: now, value }), "NX");
      else {
        const raw = await this.redis.getdel(open);
        if (raw) {
          const o = JSON.parse(raw) as { at: string; value: string };
          await this.redis.multi().lpush("health:incidents", JSON.stringify({ name, value: o.value, at: o.at, end: now })).ltrim("health:incidents", 0, 49).exec();
        }
      }
    }
    const fmt = (iso: string) => new Date(iso).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "UTC" }).replace(",", "");
    const mins = (a: string, b: string) => Math.max(1, Math.round((Date.parse(b) - Date.parse(a)) / 6e4));
    const live = (await Promise.all(rows.filter((r) => r[2] === "negative").map(async ([name]) => { const raw = await this.redis.get(`health:open:${name}`); return raw ? { name, ...(JSON.parse(raw) as { at: string; value: string }) } : null; })))
      .flatMap((o) => (o ? [[fmt(o.at), `${o.name} ${o.value.toLowerCase()} · ${mins(o.at, now)} min`, "Ongoing"] as [string, string, string]] : []));
    const past = (await this.redis.lrange("health:incidents", 0, 9)).map((r) => { const o = JSON.parse(r) as { name: string; value: string; at: string; end: string }; return [fmt(o.at), `${o.name} ${o.value.toLowerCase()} · ${mins(o.at, o.end)} min`, "Resolved"] as [string, string, string]; });
    return [...live, ...past];
  }

  // ---------------- PA8.3 platform audit ----------------
  private async auditRows(
    tx: Tx | Db,
    where: (SQL | undefined)[],
    limit: number,
  ) {
    const rows = await tx
      .select({ a: auditLogs, actor: users.name, tenant: tenants.name })
      .from(auditLogs)
      .leftJoin(users, eq(users.id, auditLogs.actorId))
      .leftJoin(tenants, eq(tenants.id, auditLogs.tenantId))
      .where(and(PLATFORM_ACTIONS, ...where))
      .orderBy(desc(auditLogs.createdAt), desc(auditLogs.id))
      .limit(limit);
    return rows.map(({ a, actor, tenant }) => {
      const d = (a.details ?? {}) as Details;
      const after = (d?.after ?? {}) as Record<string, unknown>;
      return {
        id: a.id,
        at: a.createdAt.toISOString(),
        actor: actor ?? "System",
        actorId: a.actorId,
        action: a.action.replace(/^platform\./, ""),
        ws: tenant ?? "Platform",
        wsId: a.tenantId,
        detail: String(after.detail ?? after.service ?? ""),
        reason: String(d?.reason ?? ""),
      };
    });
  }

  async platformAudit(q: z.infer<typeof AuditQuery>) {
    const c = decodeCursor(q.cursor);
    const where = [
      q.action
        ? like(auditLogs.action, `%${q.action.replace(/[%_]/g, "")}%`)
        : undefined,
      q.tenantId ? eq(auditLogs.tenantId, q.tenantId) : undefined,
      q.actorId ? eq(auditLogs.actorId, q.actorId) : undefined,
      q.from ? gte(auditLogs.createdAt, new Date(q.from)) : undefined,
      q.to
        ? lte(auditLogs.createdAt, new Date(`${q.to}T23:59:59.999Z`))
        : undefined,
      q.q
        ? or(
            ilike(users.name, `%${q.q}%`),
            ilike(tenants.name, `%${q.q}%`),
            sql`${auditLogs.details}::text ilike ${`%${q.q}%`}`,
          )
        : undefined,
      c
        ? or(
            lt(auditLogs.createdAt, new Date(String(c[0]))),
            and(
              eq(auditLogs.createdAt, new Date(String(c[0]))),
              lt(auditLogs.id, String(c[1])),
            ),
          )
        : undefined,
    ];
    const rows = await this.tx.runAsSystem((tx) =>
      this.auditRows(tx, where, q.limit + 1),
    );
    const { items, nextCursor } = page(rows, q.limit, (r) => [r.at, r.id]);
    return { rows: items, nextCursor };
  }

  async auditCsv(q: z.infer<typeof AuditQuery>) {
    const { rows } = await this.platformAudit({
      ...q,
      cursor: undefined,
      limit: 500,
    });
    // shortcut: CSV caps at 500 rows (UI export of the filtered view); move to a bulk export job if staff need more.
    const cell = (v: string) =>
      /[",\n]/.test(v) || /^[=+\-@]/.test(v)
        ? `"${(/^[=+\-@]/.test(v) ? `'${v}` : v).replace(/"/g, '""')}"`
        : v;
    return [
      "At,Actor,Action,Workspace,Detail,Reason",
      ...rows.map((r) =>
        [r.at, r.actor, r.action, r.ws, r.detail, r.reason].map(cell).join(","),
      ),
    ].join("\n");
  }
}

/** Account manager id subquery (keeps detail() to one round of parallel reads). */
const tenantsAm = (id: string) =>
  sql`(select ${tenants.accountManagerId} from ${tenants} where ${tenants.id} = ${id})`;
