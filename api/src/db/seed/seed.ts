// `make seed` (owner: N1): the demo world of komputy_web src/data/mock + src/mock, then ECL (N2), leases (N3), platform (N4).
// Idempotent: fixed ids + on conflict do nothing. Runs as system (no app.tenant_id: RLS lets every row through).
// Every account signs in with `Komputy2026`. Aline, Jean and Divine have MFA on (secret DEMO_TOTP_SECRET below).
import { and, eq, isNull, sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import { hash } from "@node-rs/argon2";
import {
  accessRequests,
  accounts,
  auditLogs,
  entitlements,
  invitations,
  memberServiceRoles,
  requestEvents,
  staff,
  supportSessions,
  tenantMemberships,
  tenants,
  twoFactor,
  usageCounters,
  userNotifications,
  users,
} from "@/db/schema";
import { GENESIS, linkHash } from "@/core/db/audit";
import type { Db, Tx } from "@/core/db/db";
import { TotpService } from "@/core/auth/totp";
import type { Env } from "@/core/config/env";
import { seedEcl, seedWalkthroughs } from "./ecl";
import { seedLeases } from "./leases";
import { seedPlatform } from "./platform";

export const DEMO_PASSWORD = "Komputy2026";
export const DEMO_TOTP_SECRET = "JBSWY3DPEHPK3PXP";
const BACKUP = [
  "7KQ2-9XMP",
  "H3VD-2LRA",
  "P8TN-6WJE",
  "Z4CF-1QYB",
  "M9GS-5KUD",
  "R2HX-8NVL",
  "B6EW-3TPZ",
  "Y5JA-7CRM",
];
const H = 3600e3,
  D = 864e5;
const at = (iso: string) => new Date(iso);

type U = {
  id: string;
  name: string;
  email: string;
  title?: string;
  phone?: string;
  lastAgo?: number | null;
  lastAt?: string;
  mfa?: boolean;
};
const USERS: U[] = [
  {
    id: "u_aline",
    name: "Aline Mugisha",
    email: "a.mugisha@kivubank.rw",
    title: "Head of Credit Risk",
    phone: "+250 788 412 903",
    lastAgo: 0,
    mfa: false, // demo login without a code; Jean and Divine keep MFA
  },
  {
    id: "u_jean",
    name: "Jean Habimana",
    email: "j.habimana@kivubank.rw",
    lastAgo: 2 * H,
    mfa: true,
  },
  {
    id: "u_eric",
    name: "Eric Uwase",
    email: "e.uwase@kivubank.rw",
    lastAgo: 30 * H,
  },
  {
    id: "u_grace",
    name: "Grace Ineza",
    email: "g.ineza@kivubank.rw",
    lastAgo: 3 * D,
  },
  {
    id: "u_divine",
    name: "Divine Mukamana",
    email: "d.mukamana@kivubank.rw",
    lastAt: "2026-10-12T09:00:00Z",
    mfa: true,
  },
  {
    id: "u_peter",
    name: "Peter Otieno",
    email: "p.otieno@northgate.co.ke",
    lastAgo: 3 * H,
  },
  {
    id: "u_claudine",
    name: "Claudine Uwimana",
    email: "c.uwimana@northgate.co.ke",
    lastAgo: 1 * D,
  },
  {
    id: "u_ruth",
    name: "Ruth Nabirye",
    email: "r.nabirye@lakeshore.ug",
    lastAgo: 30 * H,
  },
  // Komputy staff (same ids as the platform seed, which then skips them).
  {
    id: "sf_admin",
    name: "Komputy Admin",
    email: "admin@komputy.com",
    lastAgo: 0,
  },
  {
    id: "sf_kamau",
    name: "J. Kamau",
    email: "j.kamau@komputy.com",
    lastAgo: 0,
  },
  {
    id: "sf_achieng",
    name: "M. Achieng",
    email: "m.achieng@komputy.com",
    lastAgo: 0,
  },
  {
    id: "sf_bizimana",
    name: "T. Bizimana",
    email: "t.bizimana@komputy.com",
    lastAgo: 0,
  },
];
const STAFF: [string, "admin" | "sales" | "support"][] = [
  ["sf_admin", "admin"],
  ["sf_kamau", "admin"],
  ["sf_achieng", "sales"],
  ["sf_bizimana", "support"],
];

type Ent = {
  svc: string;
  state: string;
  limits?: Record<string, number>;
  trialIn?: number;
  contractRef?: string;
};
const WS: {
  id: string;
  name: string;
  legal: string;
  slug: string;
  country: string;
  currency: string;
  plan: string;
  status: string;
  am?: string;
  region?: string;
  created: string;
  domain: string;
  ents: Ent[];
  usage: [string, string, number][];
}[] = [
  {
    id: "ws_kivu",
    name: "Kivu Commercial Bank",
    legal: "Kivu Commercial Bank PLC",
    slug: "kivu",
    country: "Rwanda",
    currency: "USD",
    plan: "growth",
    status: "active",
    am: "sf_achieng",
    region: "Africa (Johannesburg)",
    created: "2026-01-14T08:00:00Z",
    domain: "kivubank.rw",
    // Trial end dates are relative (mock TODAY 2026-11-12 → "ends in 4 days") so the demo never seeds an already-expired trial.
    ents: [
      {
        svc: "ecl",
        state: "active",
        limits: { runs_month: 20, loans_run: 250000 },
        contractRef: "KCB 2026 ECL",
      },
      {
        svc: "leases",
        state: "trial",
        trialIn: 4,
        limits: { active_leases: 10, entities: 1 },
      },
      { svc: "credit-score", state: "coming-soon" },
      { svc: "ifrs17", state: "coming-soon" },
    ],
    usage: [
      ["ecl", "runs", 7],
      ["leases", "active_leases", 8],
    ],
  },
  {
    id: "ws_lakeshore",
    name: "Lakeshore Microfinance",
    legal: "Lakeshore Microfinance Ltd",
    slug: "lakeshore",
    country: "Uganda",
    currency: "USD",
    plan: "starter",
    status: "active",
    am: "sf_kamau",
    created: "2026-03-04T09:00:00Z",
    domain: "lakeshore.ug",
    ents: [
      {
        svc: "ecl",
        state: "active",
        limits: { runs_month: 10, loans_run: 25000 },
      },
    ],
    usage: [["ecl", "runs", 3]],
  },
  {
    id: "ws_northgate",
    name: "Northgate Leasing",
    legal: "Northgate Leasing Ltd",
    slug: "northgate",
    country: "Kenya",
    currency: "USD",
    plan: "trial",
    status: "trial",
    am: "sf_achieng",
    created: "2026-03-04T09:00:00Z",
    domain: "northgate.co.ke",
    ents: [
      {
        svc: "leases",
        state: "trial",
        trialIn: 1,
        limits: { active_leases: 10, entities: 1 },
      },
    ],
    usage: [["leases", "active_leases", 9]],
  },
];
// [membership id, tenant, user, workspace role, ecl, leases, status]
const MEMBERS: [string, string, string, string, string, string, string][] = [
  [
    "m_kivu_o",
    "ws_kivu",
    "u_aline",
    "owner",
    "analyst",
    "preparer",
    "active",
  ],
  [
    "m_kivu_c",
    "ws_kivu",
    "u_jean",
    "admin",
    "reviewer",
    "reviewer",
    "active",
  ],
  ["m_kivu_a", "ws_kivu", "u_eric", "member", "analyst", "none", "active"],
  [
    "m_kivu_grace",
    "ws_kivu",
    "u_grace",
    "member",
    "viewer",
    "preparer",
    "active",
  ],
  [
    "m_kivu_b",
    "ws_kivu",
    "u_divine",
    "member",
    "viewer",
    "poster",
    "disabled",
  ],
  [
    "m_lakeshore_o",
    "ws_lakeshore",
    "u_ruth",
    "owner",
    "reviewer",
    "none",
    "active",
  ],
  [
    "m_lake_aline",
    "ws_lakeshore",
    "u_aline",
    "admin",
    "reviewer",
    "none",
    "active",
  ],
  [
    "m_northgate_o",
    "ws_northgate",
    "u_peter",
    "owner",
    "none",
    "reviewer",
    "active",
  ],
  [
    "m_north_claud",
    "ws_northgate",
    "u_claudine",
    "admin",
    "none",
    "reviewer",
    "active",
  ],
  [
    "m_north_aline",
    "ws_northgate",
    "u_aline",
    "member",
    "none",
    "viewer",
    "active",
  ],
];

async function tenancy(tx: Tx, totp: TotpService) {
  const now = Date.now();
  for (const u of USERS) {
    const last = u.lastAt
      ? at(u.lastAt)
      : u.lastAgo === undefined || u.lastAgo === null
        ? null
        : new Date(now - u.lastAgo);
    await tx
      .insert(users)
      .values({
        id: u.id,
        name: u.name,
        email: u.email,
        title: u.title ?? null,
        phone: u.phone ?? null,
        isEmailVerified: true,
        lastLoginAt: last,
      })
      .onConflictDoNothing();
    if (u.mfa)
      await tx
        .insert(twoFactor)
        .values({
          id: `tf_${u.id}`,
          userId: u.id,
          secret: totp.encrypt(DEMO_TOTP_SECRET),
          backupCodes: JSON.stringify(
            BACKUP.map((c) =>
              createHash("sha256")
                .update(c.toLowerCase().replace(/-/g, ""))
                .digest("hex"),
            ),
          ),
          verified: true,
        })
        .onConflictDoNothing();
  }
  for (const [userId, role] of STAFF)
    await tx.insert(staff).values({ userId, role }).onConflictDoNothing();
  for (const w of WS) {
    await tx
      .insert(tenants)
      .values({
        id: w.id,
        name: w.name,
        slug: w.slug,
        legalName: w.legal,
        country: w.country,
        currency: w.currency,
        plan: w.plan,
        status: w.status,
        region: w.region ?? null,
        accountManagerId: w.am ?? null,
        createdAt: at(w.created),
        allowedDomains: [w.domain],
        requireMfa: false,
        sessionTimeoutHours: 8,
        idleSignout: true,
        supportPolicy: "ask",
        metadata:
          w.id === "ws_kivu"
            ? JSON.stringify({
                onboarding: { done: ["verify-email"], dismissed: false },
                onboardingUsers: {
                  u_aline: {
                    welcomed: true,
                    tourStep: null,
                    sampleRun: "none",
                    collapsed: [],
                  },
                },
              })
            : null,
      })
      .onConflictDoNothing();
    for (const e of w.ents) {
      const paid = e.state === "active";
      await tx
        .insert(entitlements)
        .values({
          id: `e_${w.slug}_${e.svc}`.slice(0, 26),
          tenantId: w.id,
          service: e.svc,
          state: e.state,
          limits: e.limits ?? {},
          watermark: e.state === "trial",
          trialEndsAt:
            e.trialIn !== undefined ? new Date(now + e.trialIn * D) : null,
          startsAt: paid
            ? at("2026-01-01T00:00:00Z")
            : e.state === "trial"
              ? new Date(now + (e.trialIn ?? 0) * D - 14 * D)
              : null,
          endsAt: paid ? at("2026-12-31T23:59:59Z") : null,
          contractRef:
            e.contractRef ??
            (paid ? `KMP-${w.slug.toUpperCase().slice(0, 4)}-26` : null),
        })
        .onConflictDoNothing();
    }
    for (const [service, metric, count] of w.usage)
      await tx
        .insert(usageCounters)
        .values({
          tenantId: w.id,
          service,
          metric,
          period:
            metric === "runs" ? new Date().toISOString().slice(0, 7) : "all",
          count,
        })
        .onConflictDoNothing();
  }
  for (const [id, tenantId, userId, wr, ecl, leases, status] of MEMBERS) {
    await tx
      .insert(tenantMemberships)
      .values({
        id,
        tenantId,
        userId,
        workspaceRole: wr,
        role: wr === "member" ? "analyst" : "administrator",
        status,
        joinedAt: at(WS.find((w) => w.id === tenantId)!.created),
      })
      .onConflictDoNothing();
    for (const [service, role] of [
      ["ecl", ecl],
      ["leases", leases],
    ])
      // Explicit "none" rows too: the platform seed then cannot fill these slots with its generic roles.
      await tx
          .insert(memberServiceRoles)
          .values({
            id: `r_${id.slice(2)}_${service}`.slice(0, 26),
            tenantId,
            membershipId: id,
            service,
            role,
          })
          .onConflictDoNothing();
  }

  // CA3 invites + the /invite/[token] demos (src/mock/auth.ts).
  const INV: [
    string,
    string,
    string,
    string,
    string,
    Record<string, string>,
    number,
    string,
  ][] = [
    [
      "inv_kivu_patrick",
      "ws_kivu",
      "p.nkurunziza@kivubank.rw",
      "u_aline",
      "member",
      { ecl: "viewer", leases: "none" },
      1,
      "pending",
    ],
    [
      "inv-kivu-eric",
      "ws_kivu",
      "e.uwase@kivubank.rw",
      "u_aline",
      "member",
      { ecl: "analyst", leases: "none" },
      7,
      "pending",
    ],
    [
      "inv-kivu-jean",
      "ws_kivu",
      "j.habimana@kivubank.rw",
      "u_aline",
      "admin",
      { ecl: "reviewer", leases: "reviewer" },
      7,
      "pending",
    ],
    [
      "inv-northgate-old",
      "ws_northgate",
      "p.otieno@northgate.co.ke",
      "u_claudine",
      "member",
      { ecl: "none", leases: "preparer" },
      -3,
      "expired",
    ],
  ];
  for (const [id, tenantId, email, by, wr, roles, days, status] of INV)
    await tx
      .insert(invitations)
      .values({
        id,
        tenantId,
        email,
        invitedByUserId: by,
        workspaceRole: wr,
        role: wr === "admin" ? "administrator" : "analyst",
        serviceRoles: roles,
        status,
        expiresAt: new Date(now + days * D),
        createdAt: new Date(now + (days - 7) * D),
      })
      .onConflictDoNothing();

  // NA1 notifications for Aline in Kivu.
  const N: [
    string,
    string,
    string,
    string,
    string,
    boolean,
    string | null,
    string | null,
  ][] = [
    [
      "n_kivu_1",
      "runs",
      "RUN 0141 is ready for your sign off",
      "Submitted by Jean Habimana · 12 min ago",
      "2026-11-12T09:02:00Z",
      false,
      "Review",
      "/ecl/runs/RUN-0141/summary",
    ],
    [
      "n_kivu_2",
      "leases",
      "Lease LSE 0087 approved",
      "Jean Habimana · 1 h ago",
      "2026-11-12T08:14:00Z",
      false,
      null,
      "/leases/register",
    ],
    [
      "n_kivu_3",
      "access",
      "Your Lease Accounting trial ends in 4 days",
      "8 of 10 leases used",
      "2026-11-12T07:00:00Z",
      false,
      "Request access",
      "/admin/services",
    ],
    [
      "n_kivu_4",
      "runs",
      "RUN 0136 failed at reconciliation",
      "11 Nov 2026 · 16:32",
      "2026-11-11T16:32:00Z",
      true,
      null,
      "/ecl/runs/RUN-0136/summary",
    ],
    [
      "n_kivu_5",
      "workspace",
      "Patrick Nkurunziza joined the workspace",
      "11 Nov 2026 · 14:17",
      "2026-11-11T14:17:00Z",
      true,
      null,
      "/admin/members",
    ],
  ];
  for (const [id, kind, title, body, when, read, action, href] of N)
    await tx
      .insert(userNotifications)
      .values({
        id,
        userId: "u_aline",
        tenantId: "ws_kivu",
        kind,
        title,
        body,
        isRead: read,
        createdAt: at(when),
        readAt: read ? at(when) : null,
        action,
        href,
      })
      .onConflictDoNothing();

  // CA5 member requests (src/data/mock/admin.ts).
  const RQ: [string, string, string, string, number, Record<string, string>][] =
    [
      [
        "rq_kivu_1",
        "u_jean",
        "access",
        "leases",
        2 * H,
        {
          title: "Jean Habimana asked for Lease Accounting access",
          meta: "Role requested: Reviewer · “I review month end close for the property portfolio.”",
          current: "ECL Reviewer · Leases Reviewer",
          requested: "Lease Accounting · Reviewer",
        },
      ],
      [
        "rq_kivu_2",
        "u_eric",
        "role",
        "ecl",
        26 * H,
        {
          title: "Eric Uwase asked for the Reviewer role in ECL",
          meta: "Currently Analyst",
          note: "Eric submitted RUN 0143. He won't be able to approve it (segregation of duties).",
          current: "ECL Analyst · Leases no access",
          requested: "ECL · Reviewer",
        },
      ],
      [
        "rq_kivu_3",
        "u_grace",
        "service",
        "credit-score",
        3 * D,
        {
          title: "Grace Ineza asked for Credit Score Modeling",
          meta: "Service not active in this workspace",
          current: "ECL Viewer · Leases Auditor",
          requested: "Credit Score Modeling",
        },
      ],
    ];
  for (const [id, by, kind, service, ago, details] of RQ)
    await tx
      .insert(accessRequests)
      .values({
        id,
        code: `REQ-K${id.slice(-1)}0${id.slice(-1)}`,
        tenantId: "ws_kivu",
        requesterId: by,
        kind,
        service,
        scope: "member",
        status: "open",
        details,
        createdAt: new Date(now - ago),
      })
      .onConflictDoNothing();
  // CA4 request history: the won capacity request (the open "full access" lead REQ-0219 comes from the platform seed).
  await tx
    .insert(accessRequests)
    .values({
      id: "rq_kivu_hist1",
      code: "REQ-0190",
      tenantId: "ws_kivu",
      requesterId: "u_aline",
      kind: "capacity",
      service: "ecl",
      scope: "platform",
      status: "won",
      source: "Services & usage",
      assigneeId: "sf_achieng",
      details: {
        title: "Increase runs to 30/month · ECL",
        company: "Kivu Commercial Bank",
        type: "More capacity",
        services: ["ECL"],
        size: "30",
      },
      createdAt: at("2026-10-03T09:00:00Z"),
    })
    .onConflictDoNothing();
  await tx
    .insert(requestEvents)
    .values({
      id: "rq_kivu_hist1_c",
      requestId: "rq_kivu_hist1",
      actorId: "u_aline",
      kind: "created",
      note: "Increase runs to 30/month from Kivu Commercial Bank",
      createdAt: at("2026-10-03T09:00:00Z"),
    })
    .onConflictDoNothing();

  // CA7 support: one waiting request + one ended session (src/mock/workspace.ts).
  await tx
    .insert(supportSessions)
    .values({
      id: "sup_02",
      tenantId: "ws_kivu",
      staffId: "sf_kamau",
      reason: "Investigate failed run RUN-0136 reconciliation check 4.",
      minutes: 120,
      status: "requested",
      createdAt: new Date(now - 10 * 6e4),
    })
    .onConflictDoNothing();
  await tx
    .insert(supportSessions)
    .values({
      id: "sup_01",
      tenantId: "ws_kivu",
      staffId: "sf_kamau",
      reason: "Investigate failed run RUN-0136",
      minutes: 120,
      status: "ended",
      decidedBy: "u_aline",
      decidedAt: at("2026-10-12T08:02:00Z"),
      startsAt: at("2026-10-12T08:02:00Z"),
      endsAt: at("2026-10-12T09:40:00Z"),
      endedBy: "u_aline",
      actionsLogged: 14,
      createdAt: at("2026-10-12T07:55:00Z"),
    })
    .onConflictDoNothing();
}

/** CA8 / Activity trail (src/data/mock/data.ts audit + admin.ts auditMore), hash-chained like AuditService.record. */
async function auditTrail(tx: Tx) {
  const [done] = await tx
    .select({ id: auditLogs.id })
    .from(auditLogs)
    .where(eq(auditLogs.id, "al_seed_kivu_01"));
  if (done) return;
  const ROWS: [string, string | null, string, string, string][] = [
    ["2026-11-05T16:22:07Z", "u_aline", "Locked period", "Sep 2026", "Leases"],
    ["2026-11-07T09:03:51Z", "u_eric", "Started run", "RUN-0143", "ECL"],
    [
      "2026-11-08T14:40:18Z",
      "u_aline",
      "Invited member",
      "p.nkurunziza@kivubank.rw",
      "Workspace",
    ],
    ["2026-11-09T10:12:44Z", "u_jean", "Returned lease", "LSE-0139", "Leases"],
    [
      "2026-11-09T15:30:00Z",
      null,
      "Trial started",
      "Lease Accounting · 14 days",
      "Leases",
    ],
    [
      "2026-11-10T11:47:10Z",
      "sf_kamau",
      "Support session started",
      "Approved by Aline Mugisha",
      "Platform",
    ],
    [
      "2026-11-10T16:05:33Z",
      "u_aline",
      "Changed role",
      "Eric Uwase: Viewer → Analyst",
      "Workspace",
    ],
    [
      "2026-11-10T17:22:09Z",
      "u_eric",
      "Uploaded PD data",
      "RUN 0143 · PD_Jan-Oct.xlsx",
      "ECL",
    ],
    ["2026-11-11T08:51:40Z", "u_jean", "Approved lease", "LSE-0087", "Leases"],
    ["2026-11-11T09:14:02Z", "u_aline", "Signed off run", "RUN-0142", "ECL"],
  ];
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtext('audit_logs_chain'))`,
  );
  const [last] = await tx
    .select({ seq: auditLogs.chainSeq, hash: auditLogs.chainHash })
    .from(auditLogs)
    .where(sql`${auditLogs.chainSeq} is not null`)
    .orderBy(sql`${auditLogs.chainSeq} desc`)
    .limit(1);
  let prev = last?.hash ?? GENESIS,
    seq = last?.seq ?? 0;
  for (const [i, [when, actorId, action, object, service]] of ROWS.entries()) {
    seq++;
    const row = {
      id: `al_seed_kivu_${String(i + 1).padStart(2, "0")}`,
      tenantId: "ws_kivu",
      actorId,
      action,
      resourceType: "seed",
      resourceId: null,
      details: { after: { object, service } },
      createdAt: at(when),
    };
    const h = linkHash(prev, seq, row);
    await tx
      .insert(auditLogs)
      .values({ ...row, chainSeq: seq, chainPrev: prev, chainHash: h });
    prev = h;
  }
}

/** Every account without a password gets the demo one (platform/ECL/leases seeds create users without credentials). */
async function credentials(tx: Tx) {
  const pw = await hash(DEMO_PASSWORD, {
    memoryCost: 65536,
    timeCost: 3,
    parallelism: 4,
  });
  const missing = await tx
    .select({ id: users.id })
    .from(users)
    .leftJoin(
      accounts,
      and(eq(accounts.userId, users.id), eq(accounts.providerId, "credential")),
    )
    .where(and(isNull(accounts.id), isNull(users.deletedAt)));
  for (const u of missing)
    await tx
      .insert(accounts)
      .values({
        id: `acc_${u.id}`.slice(0, 26),
        userId: u.id,
        accountId: u.id,
        providerId: "credential",
        password: pw,
      })
      .onConflictDoNothing();
  return missing.length;
}

export async function seed(db: Db) {
  if (process.env.NODE_ENV === "production") throw new Error("seed: refusing to run with NODE_ENV=production (demo data)");
  const secret = process.env.APP_SECRET;
  if (!secret || secret.length < 32)
    throw new Error(
      "seed: APP_SECRET (≥ 32 chars) must match the API so seeded TOTP secrets decrypt",
    );
  const totp = new TotpService({ APP_SECRET: secret } as Env);
  await db.transaction(async (tx) => {
    await tenancy(tx, totp);
    await auditTrail(tx);
  });
  await seedEcl(db);
  await seedWalkthroughs(db);
  await seedLeases(db);
  await seedPlatform(db);
  const n = await db.transaction((tx) => credentials(tx));
  console.log(
    `seed: done (${n} passwords set to ${DEMO_PASSWORD}; MFA users use TOTP secret ${DEMO_TOTP_SECRET})`,
  );
}
