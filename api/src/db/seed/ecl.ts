// Demo ECL data for Kivu Commercial Bank (owner: N2), matching the web mocks (src/data/mock/{data,results}.ts, src/mock/ecl-run.ts).
// Needs the tenancy seed first (tenant + users by email). Idempotent: skips when the tenant already has runs.
// RUN-0142 "Q3 2026 provisioning" is signed off with full loan-level results (48,312 loans tying to 12,846,210.55);
// the other computed runs carry their headline totals and one row per segment × stage so stages, trend and compare work.
import { sql, type SQL } from "drizzle-orm";
import type { Db } from "@/core/db/db";
import { newId } from "@/core/db/ids";
import {
  eclCollateralTypes,
  eclEadResults,
  eclLgdResults,
  eclLoanSummaries,
  eclOutputArtifacts,
  eclPdResults,
  eclRunExceptions,
  eclRunReviewEvents,
  eclRunUploads,
  eclRuns,
  eclSegments,
  eclThresholds,
  eclValidationJobs,
} from "@/db/schema";

const BASE = "12846210.55";
const EMAILS = {
  aline: "a.mugisha@kivubank.rw",
  jean: "j.habimana@kivubank.rw",
  eric: "e.uwase@kivubank.rw",
} as const;
type Who = keyof typeof EMAILS;
const SEGMENTS = [
  {
    name: "Retail",
    ecl: "5812440.2",
    exposure: "241200000",
    loans: 31204,
    active: true,
  },
  {
    name: "SME",
    ecl: "3401220.1",
    exposure: "118900000",
    loans: 9880,
    active: true,
  },
  {
    name: "Corporate",
    ecl: "2160904.75",
    exposure: "132600000",
    loans: 1012,
    active: true,
  },
  {
    name: "Mortgage",
    ecl: "1471645.5",
    exposure: "63400000",
    loans: 6216,
    active: true,
  },
];
const STAGES = [
  {
    stage: 1,
    ecl: "2104880.12",
    exposure: "397058434.0",
    share: "0.714",
    pd: "0.0213",
  },
  {
    stage: 2,
    ecl: "3912004.9",
    exposure: "116782025.3",
    share: "0.21",
    pd: "0.1402",
  },
  {
    stage: 3,
    ecl: "6829325.53",
    exposure: "42264423.1",
    share: "0.076",
    pd: "1",
  },
];
const LOANS: [
  string,
  string,
  string,
  1 | 2 | 3,
  string,
  string,
  string,
  string,
  string,
  string?,
][] = [
  // id, customer, segment, stage, outstanding, ead, pd, lgd, ecl, cap adjustment (ECL cap exception amount)
  [
    "LN-000184",
    "CU-22817",
    "Retail",
    1,
    "25412.1",
    "25412.1",
    "0.0213",
    "0.412",
    "204.55",
  ],
  [
    "LN-003311",
    "CU-10442",
    "SME",
    2,
    "88120",
    "91804.33",
    "0.1402",
    "0.52",
    "6690.12",
  ],
  [
    "LN-007702",
    "CU-31008",
    "Retail",
    3,
    "14300",
    "14300",
    "1",
    "0.684",
    "9781.2",
    "-904.18",
  ],
  [
    "LN-009221",
    "CU-77100",
    "Corporate",
    1,
    "72500",
    "72500",
    "0.0127",
    "0.387",
    "310.9",
  ],
  [
    "LN-010443",
    "CU-66221",
    "SME",
    2,
    "61200",
    "64800",
    "0.0814",
    "0.495",
    "2696.32",
  ],
  [
    "LN-012776",
    "CU-40211",
    "Retail",
    3,
    "8200",
    "8200",
    "1",
    "0.71",
    "5822",
    "-550",
  ],
  [
    "LN-015320",
    "CU-18830",
    "Mortgage",
    1,
    "182400",
    "182400",
    "0.0062",
    "0.18",
    "196.11",
  ],
  [
    "LN-016778",
    "CU-51210",
    "Retail",
    1,
    "9880",
    "9880",
    "0.0213",
    "0.44",
    "87.62",
  ],
  [
    "LN-017665",
    "CU-60018",
    "SME",
    3,
    "12000",
    "12000",
    "1",
    "0.66",
    "7920",
    "-620",
  ],
  [
    "LN-048291",
    "CU-90011",
    "Corporate",
    3,
    "812000",
    "812000",
    "1",
    "0.63",
    "512430.12",
  ],
  [
    "LN-048276",
    "CU-90044",
    "SME",
    3,
    "640000",
    "640000",
    "1",
    "0.66",
    "421775.36",
  ],
  [
    "LN-048273",
    "CU-90102",
    "Retail",
    3,
    "560000",
    "560000",
    "1",
    "0.69",
    "387221.8",
  ],
];
const EXCEPTIONS: [string, string, string, string, string][] = [
  // category, loan, rule (field), detail (issue), impact (action)
  [
    "Input validation",
    "LN-118802",
    "EA-11",
    "Reporting date 31 Aug 2026 ≠ run 30 Sep 2026",
    "Excluded",
  ],
  [
    "ECL cap",
    "LN-007702",
    "Cap",
    "ECL before cap 15,204.18 > outstanding 14,300.00",
    "Capped at 14,300.00",
  ],
  [
    "Input validation",
    "LN-010447",
    "EA-14",
    "First payment 15 Jun 2027 after run date 30 Sep 2026",
    "Excluded",
  ],
  [
    "ECL cap",
    "LN-012776",
    "Cap",
    "ECL before cap 8,750.00 > outstanding 8,200.00",
    "Capped at 8,200.00",
  ],
  [
    "Input validation",
    "LN-016778",
    "EA-11",
    "Reporting date 30 Sep 2026 ≠ cutoff 29 Sep 2026",
    "Excluded",
  ],
  [
    "ECL cap",
    "LN-017665",
    "Cap",
    "ECL before cap 12,620.00 > outstanding 12,000.00",
    "Capped at 12,000.00",
  ],
  [
    "Input validation",
    "LN-020114",
    "EA-14",
    "First payment after reporting date",
    "Excluded",
  ],
  [
    "ECL cap",
    "LN-021902",
    "Cap",
    "ECL before cap 5,880.00 > outstanding 5,500.00",
    "Capped at 5,500.00",
  ],
];
const RECONCILIATION = [
  {
    title: "Loan count",
    formula: "Input 48,330 = included 48,312 + excluded 18",
    passed: true,
    detail: [
      ["Input rows", "48,330"],
      ["Included", "48,312"],
      ["Excluded", "18"],
    ],
  },
  {
    title: "Outstanding balance",
    formula: "USD 556,104,882.40 = 556,104,882.40",
    passed: true,
  },
  {
    title: "Row coverage",
    formula: "1,148,920 projection rows, every included loan has ≥ 1",
    passed: true,
    detail: [
      ["Total projection rows", "1,148,920"],
      ["Included loans", "48,312"],
      ["Loans with ≥ 1 row", "48,312"],
      ["Coverage", "100.00 %"],
    ],
  },
  {
    title: "Collateral allocation",
    formula: "Allocated 313,302,118.10 = customer collateral 313,302,118.10",
    passed: true,
  },
  {
    title: "ECL buildup",
    formula:
      "Σ row losses 12,861,414.73 − cap adjustments 15,204.18 = 12,846,210.55",
    passed: true,
    detail: [
      ["Σ row losses", "12,861,414.73"],
      ["Cap adjustments", "(15,204.18)"],
      ["Total ECL", "12,846,210.55"],
    ],
  },
  {
    title: "Summary totals",
    formula: "Stage + segment summaries equal loan total",
    passed: true,
  },
  {
    title: "ECL limits",
    formula: "No loan ECL above outstanding after cap (tolerance 0.01)",
    passed: true,
  },
];
const PD_MATRIX = [
  ["S1", "0.9412", "0.0391", "0.0042"],
  ["S2", "0.2105", "0.642", "0.1203"],
  ["S3", "0.031", "0.0498", "0.8901"],
];
const INPUTS = [
  {
    kind: "PD",
    filename: "PD_Jan-Sep_2026.xlsx",
    sha: "9f2c41d0e7a71",
    size: 2_412_880,
    rows: 431_200,
    sheets: 9,
    status: "warn",
    accepted: true,
  },
  {
    kind: "LGD",
    filename: "LGD_collateral_Sep.xlsx",
    sha: "b71e09aa3c2f4",
    size: 1_180_420,
    rows: 21_904,
    sheets: 2,
    status: "ok",
    accepted: false,
  },
  {
    kind: "EAD",
    filename: "EAD_loan_book_30Sep.xlsx",
    sha: "4d0c88e12b9e0",
    size: 6_904_112,
    rows: 48_330,
    sheets: 1,
    status: "ok",
    accepted: false,
  },
];
const OUTPUTS: [string, number][] = [
  ["LOAN_DETAIL", 7.4],
  ["PORTFOLIO_SUMMARY", 3.1],
  ["PD_CALCS", 2.8],
  ["LGD", 2.1],
  ["RUNDOWN", 1.9],
  ["ECL_SUMMARY", 1.7],
];

type RunSeed = {
  key: string;
  name: string;
  reportingDate: string;
  status: string;
  engine: string;
  by: Who;
  reviewer?: Who;
  totalEcl?: string;
  exposure?: string;
  signedOffAt?: string;
  updatedAt: string;
  inputs: number;
  failure?: [string, string, string];
  validating?: boolean;
};
// Oldest first (creation order drives the RUN-000n display ref and the "prior run" deltas).
const RUNS: RunSeed[] = [
  {
    key: "RUN-0120",
    name: "Q1 2026 provisioning",
    reportingDate: "2026-03-31",
    status: "archived",
    engine: "v1.2.0",
    by: "aline",
    reviewer: "jean",
    totalEcl: "11520330.4",
    signedOffAt: "2026-04-04T10:00:00Z",
    updatedAt: "2026-04-04T10:00:00Z",
    inputs: 3,
  },
  {
    key: "RUN-0128",
    name: "Q2 2026 provisioning",
    reportingDate: "2026-06-30",
    status: "signed_off",
    engine: "v1.2.4",
    by: "aline",
    reviewer: "jean",
    totalEcl: "11893450.12",
    signedOffAt: "2026-07-03T10:00:00Z",
    updatedAt: "2026-07-03T10:00:00Z",
    inputs: 3,
  },
  {
    key: "RUN-0131",
    name: "Q2 2026: reviewer edits",
    reportingDate: "2026-06-30",
    status: "needs_review",
    engine: "v1.2.4",
    by: "jean",
    reviewer: "aline",
    totalEcl: "11990120.33",
    updatedAt: "2026-07-07T10:00:00Z",
    inputs: 3,
  },
  {
    key: "RUN-0134",
    name: "Jul 2026 month end",
    reportingDate: "2026-07-31",
    status: "signed_off",
    engine: "v1.2.4",
    by: "aline",
    reviewer: "jean",
    totalEcl: "12104330.02",
    signedOffAt: "2026-08-04T10:00:00Z",
    updatedAt: "2026-08-04T10:00:00Z",
    inputs: 3,
  },
  {
    key: "RUN-0137",
    name: "Aug 2026 month end",
    reportingDate: "2026-08-31",
    status: "signed_off",
    engine: "v1.2.4",
    by: "aline",
    reviewer: "jean",
    totalEcl: "12331870.44",
    exposure: "548900000",
    signedOffAt: "2026-09-03T10:00:00Z",
    updatedAt: "2026-09-03T10:00:00Z",
    inputs: 3,
  },
  {
    key: "RUN-0136",
    name: "Stress: SME downturn",
    reportingDate: "2026-09-30",
    status: "failed",
    engine: "v1.3.0",
    by: "jean",
    updatedAt: "2026-09-20T11:00:00Z",
    inputs: 3,
    failure: [
      "ead",
      "EAD step failed: 14 loans have Maturity Date before First Payment Date.",
      "job_01HG4K…7Q",
    ],
  },
  {
    key: "RUN-0140",
    name: "Q3 2026: collateral fix",
    reportingDate: "2026-09-30",
    status: "signed_off",
    engine: "v1.3.0",
    by: "eric",
    reviewer: "jean",
    totalEcl: "12870552.81",
    signedOffAt: "2026-10-01T15:00:00Z",
    updatedAt: "2026-10-01T15:00:00Z",
    inputs: 3,
  },
  {
    key: "RUN-0142",
    name: "Q3 2026 provisioning",
    reportingDate: "2026-09-30",
    status: "signed_off",
    engine: "v1.3.0",
    by: "aline",
    reviewer: "jean",
    totalEcl: BASE,
    exposure: "556104882.4",
    signedOffAt: "2026-10-02T17:02:00Z",
    updatedAt: "2026-10-02T17:02:00Z",
    inputs: 3,
  },
  {
    key: "RUN-0141",
    name: "Q3 2026: rerun with new LGD",
    reportingDate: "2026-09-30",
    status: "needs_review",
    engine: "v1.3.0",
    by: "jean",
    reviewer: "aline",
    totalEcl: "12912004.1",
    updatedAt: "2026-11-12T08:00:00Z",
    inputs: 3,
  },
  {
    key: "RUN-0143",
    name: "Oct 2026 month end",
    reportingDate: "2026-10-31",
    status: "draft",
    engine: "v1.3.0",
    by: "eric",
    updatedAt: "2026-11-12T09:40:00Z",
    inputs: 3,
    validating: true,
  },
  {
    key: "RUN-0144",
    name: "Nov 2026 draft",
    reportingDate: "2026-11-30",
    status: "draft",
    engine: "v1.3.0",
    by: "eric",
    updatedAt: "2026-11-12T08:00:00Z",
    inputs: 0,
  },
];

export async function seedEcl(db: Db) {
  await db.transaction(async (tx) => {
    const [t] = (await tx.execute(
      sql`select id from tenants where name = 'Kivu Commercial Bank' limit 1`,
    )) as unknown as { id: string }[];
    if (!t)
      return console.log(
        "seed ecl: tenant Kivu Commercial Bank missing, skipped",
      );
    const tenantId = t.id;
    const [has] = (await tx.execute(
      sql`select 1 from ecl_runs where tenant_id = ${tenantId} limit 1`,
    )) as unknown as unknown[];
    if (has) return console.log("seed ecl: runs exist, skipped");
    const us = (await tx.execute(
      sql`select id, email from users where email in ${Object.values(EMAILS)}`,
    )) as unknown as { id: string; email: string }[];
    const uid = (w: Who) => us.find((x) => x.email === EMAILS[w])?.id;
    if (!uid("aline") || !uid("jean") || !uid("eric"))
      return console.log("seed ecl: demo users missing, skipped");
    const user = (w: Who) => uid(w)!;

    // ── setup (E5-E8)
    await tx
      .insert(eclSegments)
      .values([
        ...SEGMENTS.map((s, i) => ({
          id: newId(),
          tenantId,
          name: s.name,
          code: s.name.toUpperCase(),
          isActive: s.active,
          createdByUserId: user("aline"),
          createdAt: new Date(i < 3 ? "2026-03-12" : "2026-07-03"),
          updatedAt: new Date(i < 3 ? "2026-03-12" : "2026-07-03"),
        })),
        {
          id: newId(),
          tenantId,
          name: "Agriculture",
          code: "AGRICULTURE",
          isActive: false,
          createdByUserId: user("aline"),
          createdAt: new Date("2026-07-07"),
          updatedAt: new Date("2026-07-07"),
        },
      ]);
    await tx.insert(eclCollateralTypes).values(
      (
        [
          ["Residential property", "35.00", 18],
          ["Commercial property", "45.00", 24],
          ["Vehicles", "50.00", 12],
          ["Cash deposits", "0.00", 0],
          ["Equipment", "60.00", 12],
        ] as const
      ).map(([name, haircut, months]) => ({
        id: newId(),
        tenantId,
        name,
        haircut,
        timeToRealize: months,
        createdByUserId: user("aline"),
      })),
    );
    await tx
      .insert(eclThresholds)
      .values({
        id: newId(),
        tenantId,
        maxMonthGap: 2,
        minTransitions: 500,
        offbooksAbsBand: "0.15",
      });

    // ── runs
    const ids: Record<string, string> = {};
    for (const [i, r] of RUNS.entries()) {
      const id = (ids[r.key] = newId());
      const created = new Date(
        Date.parse(r.reportingDate) + i * 60_000 + 86_400_000 * 2,
      ); // creation order = list order
      const locked = r.signedOffAt ? new Date(r.signedOffAt) : null;
      const computed = !!r.totalEcl;
      await tx.insert(eclRuns).values({
        id,
        tenantId,
        createdByUserId: user(r.by),
        name: r.name,
        reportingDate: r.reportingDate,
        reportingPeriod: r.reportingDate.slice(0, 7),
        currency: "USD",
        status: r.status as never,
        engineVersion: r.engine,
        totalEcl: r.totalEcl ?? null,
        totalOutstanding: computed ? (r.exposure ?? "556104882.4") : null,
        reviewedByUserId: r.reviewer ? user(r.reviewer) : null,
        reviewStatus: computed ? r.status : null,
        signedOffAt: locked,
        lockedAt:
          r.status === "signed_off" || r.status === "archived" ? locked : null,
        reconciliation: computed ? RECONCILIATION : null,
        inputHashes: Object.fromEntries(
          INPUTS.slice(0, r.inputs).map((x) => [x.kind, x.sha]),
        ),
        engineProgress:
          computed || r.failure
            ? Object.fromEntries(
                ["pd", "lgd", "ead", "ecl", "workbooks"].map((s) => [
                  s,
                  {
                    status:
                      r.failure && s !== "pd" && s !== "lgd"
                        ? s === r.failure[0]
                          ? "failed"
                          : "pending"
                        : "complete",
                    pct: 100,
                  },
                ]),
              )
            : null,
        failureStage: r.failure?.[0] ?? null,
        failureMessage: r.failure?.[1] ?? null,
        failureRef: r.failure?.[2] ?? null,
        startedAt: computed || r.failure ? created : null,
        finishedAt:
          computed || r.failure ? new Date(created.getTime() + 300_000) : null,
        createdAt: created,
        updatedAt: new Date(r.updatedAt),
      });
      const draft = r.status === "draft";
      if (r.inputs)
        await tx.insert(eclRunUploads).values(
          INPUTS.slice(0, r.inputs).map((x) => ({
            id: newId(),
            runId: id,
            tenantId,
            kind: x.kind,
            originalFilename: x.filename,
            sha256: x.sha.padEnd(64, "0"),
            storagePath: `t/${tenantId}/ecl/${id}/${x.kind}/seed/${x.filename}`,
            fileSizeBytes: x.size,
            sheetCount: x.sheets,
            rowCount: x.rows,
            validationStatus:
              draft && r.validating && x.kind === "EAD" ? null : x.status,
            warningsAccepted: x.accepted,
            createdAt: created,
          })),
        );
      if (r.validating)
        await tx
          .insert(eclValidationJobs)
          .values({
            id: newId(),
            tenantId,
            runId: id,
            scope: "ead",
            status: "running",
          });
      if (computed) {
        const ev = [
          { action: "submitted", by: r.by, comment: null as string | null },
        ];
        if (r.signedOffAt)
          ev.push({ action: "signed_off", by: r.reviewer!, comment: null });
        if (r.status === "archived")
          ev.push({
            action: "archived",
            by: r.reviewer!,
            comment: "Superseded by Q2 2026 provisioning",
          });
        await tx
          .insert(eclRunReviewEvents)
          .values(
            ev.map((e, k) => ({
              id: newId(),
              runId: id,
              tenantId,
              userId: user(e.by),
              action: e.action,
              comment: e.comment,
              createdAt: new Date(created.getTime() + (k + 1) * 3_600_000),
            })),
          );
        await tx
          .insert(eclOutputArtifacts)
          .values(
            OUTPUTS.map(([kind, mb]) => ({
              id: newId(),
              runId: id,
              tenantId,
              kind,
              storagePath: `t/${tenantId}/ecl/${id}/outputs/${kind}.xlsx`,
              sha256: "0".repeat(64),
              fileSizeBytes: Math.round(mb * 1_048_576),
              createdAt: created,
            })),
          );
        await tx
          .insert(eclPdResults)
          .values(
            SEGMENTS.flatMap((s) =>
              PD_MATRIX.map(([tr, a, b, c]) => ({
                id: newId(),
                runId: id,
                tenantId,
                segment: s.name,
                month: 1,
                transition: tr,
                s1Prob: a,
                s2Prob: b,
                s3Prob: c,
                marginalPd:
                  tr === "S3" ? "1" : tr === "S2" ? "0.1402" : "0.0213",
                cureRate: "0.0388",
              })),
            ),
          );
        if (r.key === "RUN-0142")
          await seedFullResults(tx, tenantId, id, r.reportingDate);
        else
          await seedAggregateResults(
            tx,
            tenantId,
            id,
            r.reportingDate,
            r.totalEcl!,
          );
      }
    }
    console.log(
      `seed ecl: ${RUNS.length} runs (RUN-0142 = ${ids["RUN-0142"]})`,
    );
  });
}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** Segment × stage cells tying exactly to the stage totals (last segment takes the rounding remainder); amounts in SQL numeric. */
const cells = (k: SQL) => sql`
  with seg(name, e, x, n, ord) as (values ${sql.join(
    SEGMENTS.map(
      (s, i) =>
        sql`(${s.name}::text, ${s.ecl}::numeric * ${k}, ${s.exposure}::numeric, ${s.loans}::int, ${i + 1}::int)`,
    ),
    sql`, `,
  )}),
  st(stage, e, x, share) as (values ${sql.join(
    STAGES.map(
      (s) =>
        sql`(${s.stage}::int, ${s.ecl}::numeric * ${k}, ${s.exposure}::numeric, ${s.share}::numeric)`,
    ),
    sql`, `,
  )}),
  tot as (select sum(e) as e, sum(x) as x from seg),
  c0 as (select seg.name, seg.ord, st.stage, st.e as se, st.x as sx,
           round(seg.e * st.e / tot.e, 2) as e0, round(seg.x / tot.x * st.x, 2) as x0,
           greatest(1, round(seg.n * st.share))::int as n0, round(48312 * st.share)::int as sn
         from seg, st, tot),
  cells as (select name, stage,
      case when ord = 4 then se - (sum(e0) over (partition by stage) - e0) else e0 end as e,
      case when ord = 4 then sx - (sum(x0) over (partition by stage) - x0) else x0 end as x,
      case when ord = 4 then (case when stage = 3 then 48312 - (select sum(round(48312 * share)) from st where stage < 3) else sn end) - (sum(n0) over (partition by stage) - n0) else n0 end as n
    from c0)`;

async function seedFullResults(
  tx: Tx,
  tenantId: string,
  runId: string,
  date: string,
) {
  const named = LOANS.map(([id, cu, seg, stage, out, , , , ecl, cap]) => ({
    id: newId(),
    runId,
    tenantId,
    loanId: id,
    customerId: cu,
    segment: seg,
    stage: `Stage ${stage}`,
    reportingDate: date,
    outstanding: out,
    discountedCollateral: "0",
    eclBeforeCap: ecl,
    eclCapped: !!cap,
    totalEcl: ecl,
  }));
  await tx.insert(eclLoanSummaries).values(named);
  // ECL before cap = total − cap adjustment (the adjustment is negative), done in SQL to keep numeric precision.
  await tx.execute(sql`update ecl_loan_summaries l set ecl_before_cap = l.total_ecl - v.adj::numeric
    from (values ${sql.join(
      LOANS.filter((l) => l[9]).map((l) => sql`(${l[0]}, ${l[9]})`),
      sql`, `,
    )}) v(loan, adj)
    where l.run_id = ${runId} and l.loan_id = v.loan`);
  // Remaining loans per cell; the last row of each cell takes the remainder so every total ties to the cent.
  await tx.execute(sql`${cells(sql`1`)},
    named as (select segment, ${sql.raw("nullif(regexp_replace(stage, '\\D', '', 'g'), '')::int")} as stage, count(*)::int as n, sum(total_ecl) as e, sum(outstanding) as x
              from ecl_loan_summaries where run_id = ${runId} group by 1, 2),
    rest as (select c.name, c.stage, c.n - coalesce(m.n, 0) as m, c.e - coalesce(m.e, 0) as e, c.x - coalesce(m.x, 0) as x
             from cells c left join named m on m.segment = c.name and m.stage = c.stage),
    g as (select r.*, i, row_number() over (order by r.name, r.stage, i) as rn from rest r, generate_series(1, r.m) i)
    insert into ecl_loan_summaries (id, run_id, tenant_id, loan_id, customer_id, segment, stage, reporting_date, outstanding, discounted_collateral, ecl_before_cap, ecl_capped, total_ecl)
    select ${runId.slice(0, 12)}::text || 'S' || lpad(rn::text, 8, '0'), ${runId}, ${tenantId}, 'LN-1' || lpad(rn::text, 5, '0'), 'CU-5' || lpad((rn % 40000)::text, 4, '0'),
      name, 'Stage ' || stage, ${date}::date,
      case when i < m then round(x / m, 2) else x - round(x / m, 2) * (m - 1) end, 0,
      case when i < m then round(e / m, 2) else e - round(e / m, 2) * (m - 1) end, false,
      case when i < m then round(e / m, 2) else e - round(e / m, 2) * (m - 1) end
    from g`);
  // One projection row per loan (lifetime PD, LGD and peak EAD for the loans table); LN-000184 gets its 12-month schedule.
  await tx.execute(sql`
    insert into ecl_ead_results (id, run_id, tenant_id, loan_id, customer_id, segment, stage, snapshot_date, period_since_orig, period_to_discount,
      monthly_instalment, bal_after_repayment, bal_after_missed, marginal_pd, lgw, lgd, credit_loss, discounted_ecl, cure_rate, treatment, pd_rule)
    select ${runId.slice(0, 12)}::text || 'E' || lpad((row_number() over (order by loan_id))::text, 8, '0'), run_id, tenant_id, loan_id, customer_id, segment, stage,
      reporting_date, 31, 1, 0, outstanding, outstanding,
      case stage when 'Stage 3' then 1 when 'Stage 2' then 0.1402 else 0.0213 end, 1,
      case segment when 'Mortgage' then 0.21 else 0.47 end, total_ecl, total_ecl, 0.0388,
      stage, case stage when 'Stage 3' then 'PD = 1 (credit impaired)' else 'Segment term structure' end
    from ecl_loan_summaries where run_id = ${runId} and loan_id like 'LN-1%'`);
  const sched = schedule();
  await tx.insert(eclEadResults).values(
    LOANS.filter((l) => l[0] !== "LN-000184").map(
      ([id, cu, seg, stage, , ead, pd, lgd, ecl]) => ({
        id: newId(),
        runId,
        tenantId,
        loanId: id,
        customerId: cu,
        segment: seg,
        stage: `Stage ${stage}`,
        snapshotDate: date,
        periodSinceOrig: 31,
        periodToDiscount: 1,
        monthlyInstalment: "0",
        balAfterRepayment: ead,
        balAfterMissed: ead,
        marginalPd: pd,
        lgw: "1",
        lgd,
        creditLoss: ecl,
        discountedEcl: ecl,
        cureRate: "0.0388",
        treatment: `Stage ${stage}`,
        pdRule:
          stage === 3 ? "PD = 1 (credit impaired)" : "Segment term structure",
      }),
    ),
  );
  await tx.insert(eclEadResults).values(
    sched.map((r) => ({
      id: newId(),
      runId,
      tenantId,
      loanId: "LN-000184",
      customerId: "CU-22817",
      segment: "Retail",
      stage: "Stage 1",
      snapshotDate: r.date,
      periodSinceOrig: r.since,
      periodToDiscount: r.month,
      monthlyInstalment: r.pmt,
      balAfterRepayment: r.balance,
      balAfterMissed: r.balance,
      marginalPd: r.pd,
      lgw: "1",
      lgd: "0.412",
      creditLoss: r.loss,
      discountedEcl: r.loss,
      cureRate: "0.0388",
      treatment: "Stage 1",
      pdRule: "Segment term structure",
    })),
  );
  await tx
    .insert(eclLgdResults)
    .values(
      LOANS.map(([id, cu]) => ({
        id: newId(),
        runId,
        tenantId,
        loanId: id,
        customerId: cu,
        eir: "0.125",
        sumDiscountedCollat: "0",
      })),
    );
  // Exceptions: the eight mock lines, then filler to the register counts (18 input validation, 46 ECL cap).
  const rows = EXCEPTIONS.map(([category, loan, field, issue, action], i) => ({
    id: newId(),
    runId,
    tenantId,
    seq: i + 1,
    category,
    dataset: category === "ECL cap" ? "ECL" : "EAD",
    loanId: loan,
    customerId: "",
    field,
    value: "",
    issue,
    action,
  }));
  for (let i = rows.length; i < 64; i++) {
    const cap = i % 64 >= 8 + 14; // 14 more input validation (18), the rest ECL cap (46)
    rows.push({
      id: newId(),
      runId,
      tenantId,
      seq: i + 1,
      category: cap ? "ECL cap" : "Input validation",
      dataset: cap ? "ECL" : "EAD",
      loanId: `LN-1${String(i * 701).padStart(5, "0")}`,
      customerId: "",
      field: cap ? "Cap" : "EA-11",
      value: "",
      issue: cap ? "ECL before cap > outstanding" : "Reporting date ≠ run date",
      action: cap ? "Capped at outstanding" : "Excluded",
    });
  }
  await tx.insert(eclRunExceptions).values(rows);
}

/** Other computed runs: one summary row per segment × stage, scaled to the run's total (mock ecl-run.ts `k`). */
async function seedAggregateResults(
  tx: Tx,
  tenantId: string,
  runId: string,
  date: string,
  total: string,
) {
  await tx.execute(sql`${cells(sql`(${total}::numeric / ${BASE}::numeric)`)}
    insert into ecl_loan_summaries (id, run_id, tenant_id, loan_id, customer_id, segment, stage, reporting_date, outstanding, discounted_collateral, ecl_before_cap, ecl_capped, total_ecl)
    select ${runId.slice(0, 12)}::text || 'A' || lpad((row_number() over (order by name, stage))::text, 8, '0'), ${runId}, ${tenantId},
      'AGG-' || upper(name) || '-' || stage, 'AGG', name, 'Stage ' || stage, ${date}::date, round(x, 2), 0, round(e, 2), false, round(e, 2)
    from cells`);
}

/** LN-000184 monthly schedule (results.loanSchedule): level payment at 12.5 % over 29 months; losses scaled so Σ = 204.55. */
function schedule() {
  // shortcut: demo schedule computed in JS floats then fixed to strings; real schedules come from the engine.
  const r = 0.125 / 12,
    n = 29,
    bal0 = 25412.1,
    pmt = (bal0 * r) / (1 - (1 + r) ** -n),
    lgd = 0.412;
  const raw = Array.from({ length: 12 }, (_, i) => {
    const bal = bal0 * (1 + r) ** i - pmt * (((1 + r) ** i - 1) / r);
    const mpd = 0.0016 + i * 0.00005,
      df = (1 + r) ** -(i + 1);
    return { i, bal, mpd, loss: bal * mpd * lgd * df };
  });
  const k = 204.55 / raw.reduce((a, x) => a + x.loss, 0);
  const cents = raw.map((x) => Math.round(x.loss * k * 100));
  cents[11] += 20455 - cents.reduce((a, b) => a + b, 0);
  return raw.map((x, i) => {
    const d = new Date(Date.UTC(2026, 9 + i, 0));
    return {
      month: i + 1,
      since: 31 + i,
      date: d.toISOString().slice(0, 10),
      pmt: pmt.toFixed(6),
      balance: x.bal.toFixed(6),
      pd: (x.mpd * k).toFixed(8),
      loss: (cents[i] / 100).toFixed(2),
    };
  });
}

/**
 * Data for the walkthrough screens on Kivu's fully seeded run (Q3 2026 provisioning), added to existing seeds without
 * touching other rows: per-loan LGD detail (collateral that ties to each loan's LGD: LGW = LGD / (1 − cure)) and a PD
 * observation snapshot (three months of staging per loan). Idempotent: only fills what's missing.
 */
export async function seedWalkthroughs(db: Db) {
  await db.transaction(async (tx) => {
    const [run] = (await tx.execute(sql`select id from ecl_runs where tenant_id = 'ws_kivu' and name = 'Q3 2026 provisioning' and deleted_at is null limit 1`)) as unknown as { id: string }[];
    if (!run) return console.log("seed walkthroughs: Kivu Q3 run missing, skipped");
    const types = (await tx.execute(sql`select name, haircut::float8 as h, time_to_realize as m from ecl_collateral_types where tenant_id = 'ws_kivu' and deleted_at is null and is_active order by haircut`)) as unknown as { name: string; h: number; m: number }[];
    const eir = 0.125, cure = 0.0388;
    // shortcut: demo collateral computed in JS floats then fixed to 6 dp; real detail comes from the engine (persist.lgd_detail).
    let n = 0;
    for (const [i, [id, , , , out, ead, , lgd]] of LOANS.entries()) {
      const t = types[i % Math.max(1, types.length)];
      const lgw = Math.min(1, Number(lgd) / (1 - cure));
      const dc = i % 4 === 3 || !t ? 0 : Number(ead) * (1 - lgw); // every 4th loan unsecured
      const factor = t ? (1 - t.h / 100) * (1 + eir) ** -(t.m / 12) : 0;
      const value = factor ? dc / factor : 0;
      const detail = { outstanding: out, customerExposure: out, proportion: "1", collateral: t && dc ? [{ type: t.name, value: value.toFixed(6), allocated: value.toFixed(6), haircut: String(t.h / 100), years: String(t.m / 12), factor: factor.toFixed(10), discounted: dc.toFixed(6) }] : [] };
      const r = (await tx.execute(sql`update ecl_lgd_results set detail = ${JSON.stringify(detail)}::jsonb, sum_discounted_collat = ${dc.toFixed(6)}::numeric
        where run_id = ${run.id} and loan_id = ${id} and detail is null returning loan_id`)) as unknown as unknown[];
      if (r.length) await tx.execute(sql`update ecl_loan_summaries set discounted_collateral = ${dc.toFixed(6)}::numeric where run_id = ${run.id} and loan_id = ${id}`);
      n += r.length;
    }
    const months = [["Jul 2026", "2026-07"], ["Aug 2026", "2026-08"], ["Sep 2026", "2026-09"]];
    const loans = LOANS.flatMap(([id, , seg, stage], i) => months.map(([label, key], k) => {
      const from = k === 0 ? (stage === 1 ? 1 : stage - 1) : stage;
      const to = k === 1 && i % 5 === 4 ? "offbooks" : stage; // every 5th loan leaves the book in August
      return { loan_id: id, segment: seg, reporting_month: label, reporting_month_key: key, staging: from, next_staging: to, is_final_month: k === 2 };
    }));
    const snap = (await tx.execute(sql`insert into ecl_pd_observation_snapshots (id, run_id, tenant_id, engine_version, payload)
      values (${run.id.slice(0, 12) + "PDSNAP000000"}, ${run.id}, 'ws_kivu', 'v1.0.0', ${JSON.stringify({ loans, segments: [], engine_version: "v1.0.0" })}::jsonb)
      on conflict (run_id) do nothing returning id`)) as unknown as unknown[];
    console.log(`seed walkthroughs: ${n} LGD details, ${snap.length} PD snapshot`);
  });
}
