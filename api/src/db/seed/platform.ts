// Platform (staff console) demo data, from komputy_web src/data/mock/platform.ts + src/mock/platform.ts. Idempotent (fixed ids, on conflict do nothing).
// Call as system (no app.tenant_id). Staff logins get no password here: the auth seed (N1) sets credentials by email.
import { and, eq, isNull } from "drizzle-orm";
import {
  accessRequests,
  catalog,
  engineVersions,
  entitlements,
  memberServiceRoles,
  requestEvents,
  staff,
  supportSessions,
  tenantMemberships,
  tenants,
  users,
  workspaceNotes,
} from "@/db/schema";
import type { Db, Tx } from "@/core/db/db";

const DAY = 864e5;
const at = (iso: string) => new Date(iso);

async function user(
  db: Db | Tx,
  id: string,
  name: string,
  email: string,
  extra: Partial<typeof users.$inferInsert> = {},
) {
  await db
    .insert(users)
    .values({ id, name, email, isEmailVerified: true, ...extra })
    .onConflictDoNothing();
  const [u] = await db
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.email, email), isNull(users.deletedAt)));
  return u.id;
}

const STAFF = [
  ["sf_kamau", "J. Kamau", "j.kamau@komputy.com", "admin"],
  ["sf_achieng", "M. Achieng", "m.achieng@komputy.com", "sales"],
  ["sf_bizimana", "T. Bizimana", "t.bizimana@komputy.com", "support"],
] as const;

type Ent = {
  svc: "ecl" | "leases";
  state: string;
  trialEnds?: string;
  limits: Record<string, number>;
};
const WS: {
  key: string;
  name: string;
  country: string;
  owner: [string, string];
  am?: string;
  status: string;
  plan: string;
  policy: string;
  ents: Ent[];
  lastDays: number;
  mrr?: number;
}[] = [
  {
    key: "kivu",
    name: "Kivu Commercial Bank",
    country: "Rwanda",
    owner: ["Aline Mugisha", "a.mugisha@kivubank.rw"],
    am: "sf_achieng",
    status: "active",
    plan: "growth",
    policy: "ask",
    lastDays: 0,
    mrr: 90000,
    ents: [
      {
        svc: "ecl",
        state: "active",
        limits: { runs_month: 20, loans_run: 250000 },
      },
      {
        svc: "leases",
        state: "trial",
        trialEnds: "2026-11-16",
        limits: { active_leases: 10, entities: 1 },
      },
    ],
  },
  {
    key: "northgate",
    name: "Northgate Leasing",
    country: "Kenya",
    owner: ["Peter Otieno", "p.otieno@northgate.co.ke"],
    am: "sf_achieng",
    status: "trial",
    plan: "trial",
    policy: "ask",
    lastDays: 0,
    ents: [
      {
        svc: "leases",
        state: "trial",
        trialEnds: "2026-11-13",
        limits: { active_leases: 10, entities: 1 },
      },
    ],
  },
  {
    key: "lakeshore",
    name: "Lakeshore Microfinance",
    country: "Uganda",
    owner: ["Ruth Nabirye", "r.nabirye@lakeshore.ug"],
    am: "sf_kamau",
    status: "active",
    plan: "starter",
    policy: "ask",
    lastDays: 1,
    mrr: 45000,
    ents: [
      {
        svc: "ecl",
        state: "active",
        limits: { runs_month: 10, loans_run: 25000 },
      },
    ],
  },
  {
    key: "highland",
    name: "Highland SACCO",
    country: "Rwanda",
    owner: ["Claude Mugabo", "c.mugabo@highland.rw"],
    am: "sf_achieng",
    status: "active",
    plan: "starter",
    policy: "ask",
    lastDays: 41,
    ents: [
      {
        svc: "ecl",
        state: "suspended",
        limits: { runs_month: 5, loans_run: 25000 },
      },
    ],
  },
  {
    key: "coastal",
    name: "Coastal Credit Ltd",
    country: "Tanzania",
    owner: ["Amina Said", "a.said@coastalcredit.tz"],
    status: "trial",
    plan: "trial",
    policy: "ask",
    lastDays: 3,
    ents: [],
  },
  {
    key: "volta",
    name: "Volta Agri Finance",
    country: "Ghana",
    owner: ["Kwame Mensah", "k.mensah@volta.gh"],
    am: "sf_kamau",
    status: "trial",
    plan: "trial",
    policy: "ask",
    lastDays: 0,
    ents: [
      {
        svc: "ecl",
        state: "trial",
        trialEnds: "2026-11-15",
        limits: { runs_month: 3, loans_run: 5000 },
      },
    ],
  },
  {
    key: "umoja",
    name: "Umoja Savings Bank",
    country: "Kenya",
    owner: ["Grace Wanjiru", "g.wanjiru@umoja.co.ke"],
    am: "sf_achieng",
    status: "active",
    plan: "enterprise",
    policy: "auto",
    lastDays: 0,
    mrr: 250000,
    ents: [
      {
        svc: "ecl",
        state: "active",
        limits: { runs_month: 30, loans_run: 1000000 },
      },
      {
        svc: "leases",
        state: "active",
        limits: { active_leases: 250, entities: 3 },
      },
    ],
  },
  {
    key: "imara",
    name: "Imara Holdings",
    country: "Uganda",
    owner: ["Moses Okello", "m.okello@imara.ug"],
    am: "sf_kamau",
    status: "trial",
    plan: "trial",
    policy: "never",
    lastDays: 64,
    ents: [
      {
        svc: "leases",
        state: "expired",
        limits: { active_leases: 10, entities: 1 },
      },
    ],
  },
];

const LEADS = [
  {
    code: "REQ-0231",
    ws: "coastal",
    kind: "quote",
    stage: "new",
    svc: "ecl",
    d: {
      type: "Quote",
      company: "Coastal Credit Ltd",
      services: ["ECL"],
      size: "40k loans/run",
      contact: "Amina Said · a.said@coastalcredit.tz",
      message:
        "We report quarterly to the Bank of Tanzania and need IFRS 9 staging.",
    },
    source: "From pricing calculator",
    age: 3,
  },
  {
    code: "REQ-0233",
    ws: "kivu",
    kind: "service",
    stage: "new",
    svc: "credit-score",
    d: {
      type: "Forwarded",
      company: "Grace Ineza (Kivu)",
      services: ["Credit Score Modeling"],
      size: "Forwarded by a member",
    },
    source: "Kivu admin",
    age: 1,
  },
  {
    code: "REQ-0234",
    ws: null,
    kind: "waitlist",
    stage: "new",
    svc: "ifrs17",
    d: {
      type: "Waitlist",
      company: "Waitlist: 4 sign ups",
      services: ["IFRS 17 Insurance Contracts"],
      size: "4 workspaces",
    },
    source: "Locked screens",
    age: 2,
  },
  {
    code: "REQ-0219",
    ws: "kivu",
    kind: "access",
    stage: "contacted",
    svc: "leases",
    assignee: "sf_achieng",
    d: {
      type: "Full access",
      company: "Kivu Commercial Bank",
      services: ["Leases"],
      size: "250 leases",
      contact: "Aline Mugisha · a.mugisha@kivubank.rw · +250 788 000 114",
      message:
        "We'd like to move Lease Accounting to full access before our December close.",
    },
    source: "Trial banner",
    age: 4,
  },
  {
    code: "REQ-0214",
    ws: "northgate",
    kind: "access",
    stage: "negotiating",
    svc: "leases",
    assignee: "sf_achieng",
    d: {
      type: "Activate",
      company: "Northgate Leasing",
      services: ["Leases"],
      size: "3 entities",
    },
    source: "Sales call",
    age: 9,
  },
  {
    code: "REQ-0205",
    ws: "lakeshore",
    kind: "capacity",
    stage: "won",
    svc: "ecl",
    assignee: "sf_kamau",
    d: {
      type: "More capacity",
      company: "Lakeshore Microfinance",
      services: ["ECL"],
      size: "10 → 20 runs",
    },
    source: "Request more drawer",
    age: 6,
  },
  {
    code: "REQ-0198",
    ws: "imara",
    kind: "trial",
    stage: "lost",
    svc: "leases",
    assignee: "sf_kamau",
    d: {
      type: "Trial",
      company: "Imara Holdings",
      services: ["Leases"],
      size: "40 leases",
    },
    source: "Trial",
    age: 21,
  },
] as const;

const CATALOG = {
  services: [
    { name: "Expected Credit Loss", status: "live" },
    { name: "Lease Accounting", status: "live" },
    { name: "Credit Score Modeling", status: "soon" },
    { name: "IFRS 17 Insurance Contracts", status: "soon" },
  ],
  packages: [
    {
      name: "Starter",
      price: "USD 450",
      unit: "/ month",
      detail: "For SACCOs and small MFIs",
      cta: "Start a trial",
      featured: false,
      features: ["5 ECL runs / month", "25,000 loans per run", "Email support"],
    },
    {
      name: "Growth",
      price: "USD 900",
      unit: "/ month",
      detail: "For tier 2 and 3 banks",
      cta: "Start a trial",
      featured: false,
      features: [
        "20 ECL runs / month",
        "250,000 loans per run",
        "Lease Accounting add on",
        "Named account manager",
      ],
    },
    {
      name: "Enterprise",
      price: "Custom",
      unit: "annual",
      detail: "For tier 1 banks and groups",
      cta: "Talk to sales",
      featured: true,
      features: [
        "Unlimited runs",
        "Multi entity consolidation",
        "SSO and audit exports",
        "Dedicated support",
      ],
    },
  ],
  trialDefaults: [
    ["Expected Credit Loss", "3 runs · 5,000 loans/run · 14 days"],
    ["Lease Accounting", "10 leases · 1 entity · 14 days"],
  ],
};

const ENGINES = [
  {
    id: "ev_ecl_130",
    service: "ecl",
    version: "v1.3.0",
    status: "promoted",
    isCurrent: true,
    releaseDate: "2026-10-02",
    changelog: [
      "Lifetime PD term structure for Stage 2",
      "Faster collateral haircut lookups (-38 %)",
      "Fix: rounding in segment totals",
    ],
  },
  {
    id: "ev_ecl_124",
    service: "ecl",
    version: "v1.2.4",
    status: "available",
    isCurrent: false,
    releaseDate: "2026-06-14",
    changelog: ["Security patch"],
  },
  {
    id: "ev_ecl_131rc",
    service: "ecl",
    version: "v1.3.1-rc",
    status: "available",
    isCurrent: false,
    releaseDate: "2026-11-06",
    changelog: [
      "Macro overlay scenarios up to 5",
      "Fix: Stage 3 cure period edge case",
    ],
  },
  {
    id: "ev_leases_100",
    service: "leases",
    version: "leases-1.0.0",
    status: "promoted",
    isCurrent: true,
    releaseDate: "2026-09-01",
    changelog: ["First release: IFRS 16 lessee model"],
  },
];

/** Seeds staff, eight demo workspaces with owners/members/entitlements, the requests pipeline, catalog, engine versions, notes and a support session. */
export async function seedPlatform(db: Db) {
  await db.transaction(async (tx) => {
    const now = Date.now();
    const staffIds: Record<string, string> = {};
    for (const [key, name, email, role] of STAFF) {
      staffIds[key] = await user(tx, key, name, email, {
        lastLoginAt: new Date(now),
      });
      await tx
        .insert(staff)
        .values({ userId: staffIds[key], role })
        .onConflictDoNothing();
    }
    const wsIds: Record<string, string> = {};
    for (const w of WS) {
      const id = `ws_${w.key}`;
      wsIds[w.key] = id;
      await tx
        .insert(tenants)
        .values({
          id,
          name: w.name,
          slug: w.key,
          legalName: w.name,
          country: w.country,
          plan: w.plan,
          status: w.status,
          supportPolicy: w.policy,
          accountManagerId: w.am ? staffIds[w.am] : null,
          mrrCents: w.mrr ?? 0,
          createdAt: at("2026-03-04T09:00:00Z"),
          allowedDomains: [w.owner[1].split("@")[1]],
        })
        .onConflictDoNothing();
      const domain = w.owner[1].split("@")[1];
      const people: [string, string, string, string, boolean, number | null][] =
        [
          [`u_${w.key}_o`, w.owner[0], w.owner[1], "owner", true, w.lastDays],
          [
            `u_${w.key}_a`,
            "Eric Uwase",
            `e.uwase@${domain}`,
            "admin",
            true,
            w.lastDays + 1,
          ],
          [
            `u_${w.key}_b`,
            "Divine Mukamana",
            `d.mukamana@${domain}`,
            "member",
            false,
            20,
          ],
          [
            `u_${w.key}_c`,
            "Jean Habimana",
            `j.habimana@${domain}`,
            "member",
            true,
            null,
          ],
        ];
      for (const [uid, name, email, role, active, last] of people) {
        const realId = await user(tx, uid, name, email, {
          lastLoginAt: last === null ? null : new Date(now - last * DAY),
          isEmailVerified: last !== null,
        });
        const mid = `m_${uid.slice(2)}`;
        await tx
          .insert(tenantMemberships)
          .values({
            id: mid,
            tenantId: id,
            userId: realId,
            workspaceRole: role,
            role: role === "member" ? "analyst" : "administrator",
            status: active ? "active" : "disabled",
          })
          .onConflictDoNothing();
        for (const e of w.ents)
          await tx
            .insert(memberServiceRoles)
            .values({
              id: `r_${uid.slice(2)}_${e.svc}`.slice(0, 26),
              tenantId: id,
              membershipId: mid,
              service: e.svc,
              role: role === "member" ? "viewer" : "reviewer",
            })
            .onConflictDoNothing();
      }
      for (const e of w.ents) {
        await tx
          .insert(entitlements)
          .values({
            id: `e_${w.key}_${e.svc}`,
            tenantId: id,
            service: e.svc,
            state: e.state,
            limits: e.limits,
            watermark: e.state === "trial",
            trialEndsAt: e.trialEnds ? at(`${e.trialEnds}T23:59:59Z`) : null,
            ...(e.state !== "trial" && {
              startsAt: at("2026-01-01T00:00:00Z"),
              endsAt: at("2026-12-31T23:59:59Z"),
              contractRef: `KMP-${w.key.toUpperCase().slice(0, 4)}-26`,
            }),
          })
          .onConflictDoNothing();
      }
    }
    for (const l of LEADS) {
      const id = `rq_${l.code.slice(4)}`;
      await tx
        .insert(accessRequests)
        .values({
          id,
          code: l.code,
          tenantId: l.ws ? wsIds[l.ws] : null,
          kind: l.kind,
          service: l.svc,
          scope: "platform",
          status: l.stage,
          details: l.d,
          source: l.source,
          assigneeId: "assignee" in l ? staffIds[l.assignee] : null,
          createdAt: new Date(now - l.age * DAY),
        })
        .onConflictDoNothing();
      await tx
        .insert(requestEvents)
        .values({
          id: `${id}_c`,
          requestId: id,
          kind: "created",
          note: `Created · ${l.source}`,
          createdAt: new Date(now - l.age * DAY),
        })
        .onConflictDoNothing();
      if (l.stage !== "new")
        await tx
          .insert(requestEvents)
          .values({
            id: `${id}_m`,
            requestId: id,
            actorId: "assignee" in l ? staffIds[l.assignee] : null,
            kind: "moved",
            note: `Moved to ${l.stage}`,
            createdAt: new Date(now - (l.age - 1) * DAY),
          })
          .onConflictDoNothing();
    }
    await tx
      .insert(catalog)
      .values({
        id: "main",
        draft: CATALOG,
        published: CATALOG,
        publishedAt: new Date(now),
        publishedBy: staffIds.sf_kamau,
      })
      .onConflictDoNothing();
    for (const e of ENGINES)
      await tx
        .insert(engineVersions)
        .values({
          ...e,
          promotedAt: e.isCurrent ? at(`${e.releaseDate}T10:00:00Z`) : null,
          promotedBy: e.isCurrent ? staffIds.sf_kamau : null,
        })
        .onConflictDoNothing();
    await tx
      .insert(workspaceNotes)
      .values([
        {
          id: "wn_kivu_1",
          tenantId: wsIds.kivu,
          authorId: staffIds.sf_achieng,
          body: "Board approved IFRS 9 rollout for Q1. Wants quarterly BNR pack.",
          createdAt: at("2026-11-02T09:00:00Z"),
        },
        {
          id: "wn_kivu_2",
          tenantId: wsIds.kivu,
          authorId: staffIds.sf_kamau,
          body: "Prefers calls on Tuesday mornings (EAT).",
          createdAt: at("2026-10-18T09:00:00Z"),
        },
      ])
      .onConflictDoNothing();
    await tx
      .insert(supportSessions)
      .values({
        id: "ss_kivu_1",
        tenantId: wsIds.kivu,
        staffId: staffIds.sf_kamau,
        reason: "Investigate failed run RUN 0136",
        minutes: 120,
        status: "ended",
        startsAt: at("2026-11-10T11:47:10Z"),
        endsAt: at("2026-11-10T13:47:10Z"),
        actionsLogged: 4,
      })
      .onConflictDoNothing();
  });
  // shortcut: platform audit demo rows are not seeded (hash chain must go through AuditService); real staff actions fill /platform/audit.
}
