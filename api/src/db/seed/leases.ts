// Demo Lease Accounting data for Kivu Commercial Bank (owner: N3), matching the web mocks
// (komputy_web src/data/mock/leases.ts + src/mock/leases.ts). Needs the tenancy seed first. Idempotent: skips when the entity exists.
// Versions carry the mock liability/ROU as calc_*; one outbox `leases.calculate {mode:"books"}` per booked lease lets the
// Python engine build lease_books from the terms when the stack runs (payments are the annuities that give those liabilities).
import { sql } from "drizzle-orm";
import type { Db } from "@/core/db/db";
import { newId } from "@/core/db/ids";
import {
  leaseActualPayments,
  leaseCloseRuns,
  leaseCounterparties,
  leaseEntities,
  leaseJournalBatches,
  leaseJournalLines,
  leasePeriods,
  leases,
  leaseSetupVersions,
  leaseVersions,
  outbox,
} from "@/db/schema";

const EMAILS = {
  aline: "a.mugisha@kivubank.rw",
  jean: "j.habimana@kivubank.rw",
  eric: "e.uwase@kivubank.rw",
  grace: "g.ineza@kivubank.rw",
} as const;
type Who = keyof typeof EMAILS;
const GL: Record<string, string> = {
  rou_cost: "1610-100",
  rou_accdep: "1610-900",
  lease_liability: "2410-200",
  interest_expense: "7110-300",
  depreciation_expense: "6420-100",
  cash_payable: "2010-500",
  restoration_provision: "2450-100",
  idc_clearing: "1990-100",
  incentive_receivable: "1350-200",
  modification_gain_loss: "7190-100",
  lease_expense: "6430-100",
};
const CURVE = [
  [1, "0.0825"],
  [2, "0.089"],
  [3, "0.095"],
  [5, "0.1"],
  [7, "0.104"],
  [10, "0.1075"],
] as const;
const CURVE_OCT = [
  [1, "0.085"],
  [2, "0.0915"],
  [3, "0.0975"],
  [5, "0.1025"],
  [7, "0.1065"],
  [10, "0.11"],
] as const;

type L = {
  code: string;
  name: string;
  cp: string;
  cls: string;
  start?: string;
  end?: string;
  liab?: string;
  rou?: string;
  rate?: string;
  pay?: string;
  st: string;
  by: Who;
  exempt?: string;
};
// status → versions: approved | submitted (v1 in review) | modified (v2 modification) | expiring | draft (returned) | terminated (v2 termination)
const LEASES: L[] = [
  {
    code: "LSE-0087",
    name: "Kigali Heights, Floor 4 office",
    cp: "Kigali Heights Properties",
    cls: "property",
    start: "2027-01-01",
    end: "2029-12-31",
    liab: "24868.52",
    rou: "24868.52",
    rate: "0.1",
    pay: "802.44",
    st: "approved",
    by: "eric",
  },
  {
    code: "LSE-0142",
    name: "Nyarutarama branch",
    cp: "Nyarutarama Estates",
    cls: "property",
    start: "2026-11-01",
    end: "2031-10-31",
    liab: "412550.00",
    rou: "418050.00",
    rate: "0.095",
    pay: "8664.32",
    st: "submitted",
    by: "eric",
  },
  {
    code: "LSE-0118",
    name: "Fleet, 12 Toyota Hilux",
    cp: "Northgate Leasing",
    cls: "vehicles",
    start: "2025-03-01",
    end: "2029-02-28",
    liab: "286410.76",
    rou: "279880.40",
    rate: "0.095",
    pay: "7195.54",
    st: "approved",
    by: "grace",
  },
  {
    code: "LSE-0101",
    name: "Data centre racks",
    cp: "Volta IT Rentals",
    cls: "it",
    start: "2024-07-01",
    end: "2027-06-30",
    liab: "98204.30",
    rou: "95010.20",
    rate: "0.105",
    pay: "3191.88",
    st: "modified",
    by: "eric",
  },
  {
    code: "LSE-0076",
    name: "Musanze branch",
    cp: "Virunga Properties",
    cls: "property",
    start: "2022-01-01",
    end: "2026-12-31",
    liab: "18920.11",
    rou: "17880.50",
    rate: "0.09",
    pay: "392.75",
    st: "approved",
    by: "grace",
  },
  {
    code: "LSE-0133",
    name: "ATM site, Kimironko",
    cp: "City Mall Rwanda",
    cls: "equipment",
    start: "2026-02-01",
    end: "2031-01-31",
    liab: "61880.00",
    rou: "60120.00",
    rate: "0.1",
    pay: "1314.77",
    st: "approved",
    by: "eric",
  },
  {
    code: "LSE-0012",
    name: "Head office, floors 2 to 3",
    cp: "Kigali Heights Properties",
    cls: "property",
    start: "2021-01-01",
    end: "2030-12-31",
    liab: "3104220.98",
    rou: "2980330.12",
    rate: "0.085",
    pay: "38487.90",
    st: "approved",
    by: "aline",
  },
  {
    code: "LSE-0139",
    name: "Laptops refresh 2026",
    cp: "Volta IT Rentals",
    cls: "it",
    st: "draft",
    by: "aline",
  },
  {
    code: "LSE-0058",
    name: "Rubavu branch",
    cp: "Lake Kivu Holdings",
    cls: "property",
    start: "2020-04-01",
    end: "2026-03-31",
    liab: "150000.00",
    rou: "150000.00",
    rate: "0.09",
    pay: "2703.83",
    st: "terminated",
    by: "aline",
  },
  {
    code: "LSE-0121",
    name: "Generator, Huye",
    cp: "Northgate Leasing",
    cls: "property",
    start: "2026-05-01",
    end: "2027-04-30",
    rate: "",
    pay: "1250.00",
    st: "approved",
    by: "grace",
    exempt: "low_value",
  },
];

const terms = (l: L) => ({
  commencementDate: l.start ?? "",
  endDate: l.end ?? "",
  manualLines: [],
  nonLeasePerPayment: "0",
  separateNonLease: true,
  prepaidBeforeCommencement: "0",
  initialDirectCosts: "0",
  incentivesReceived: "0",
  restorationEstimate: "0",
  paymentRule: {
    amount: l.pay ?? "",
    frequency: "monthly",
    timing: "arrears",
    escalation: { type: "none" },
    rentFreeMonths: 0,
  },
});
const assessment = (l: L) => ({
  identifiedAsset: true,
  rightToControl: true,
  exemption: l.exempt ?? "none",
  exemptionRationale: l.exempt
    ? "Generator below the low value threshold."
    : "",
  options: [],
  purchaseOption: { exists: false, reasonablyCertain: null, rationale: "" },
  termRationale: "Non cancellable term per the signed contract.",
});
const at = (s: string) => new Date(s);
const comment = (by: string, when: string, text: string, kind: string) => ({
  id: newId(),
  by,
  at: when,
  text,
  kind,
});

export async function seedLeases(db: Db) {
  await db.transaction(async (tx) => {
    const [t] = (await tx.execute(
      sql`select id from tenants where name = 'Kivu Commercial Bank' limit 1`,
    )) as unknown as { id: string }[];
    if (!t)
      return console.log(
        "seed leases: tenant Kivu Commercial Bank missing, skipped",
      );
    const tenantId = t.id;
    const [has] = (await tx.execute(
      sql`select 1 from lease_entities where tenant_id = ${tenantId} limit 1`,
    )) as unknown as unknown[];
    if (has) return console.log("seed leases: entity exists, skipped");
    const us = (await tx.execute(
      sql`select id, email from users where email in ${Object.values(EMAILS)}`,
    )) as unknown as { id: string; email: string }[];
    const uid = (w: Who) => us.find((x) => x.email === EMAILS[w])?.id;
    if (!uid("aline") || !uid("jean") || !uid("eric"))
      return console.log("seed leases: demo users missing, skipped");
    const u = (w: Who) => uid(w) ?? uid("aline")!;

    // ── setup: entity, GL, policies (v2 pending), rate curve (v2 pending), periods May to Oct 2026
    const entityId = newId();
    await tx
      .insert(leaseEntities)
      .values({
        id: entityId,
        tenantId,
        name: "Kivu Commercial Bank Plc",
        currency: "USD",
        country: "Rwanda",
        fyStartMonth: 1,
        bookName: "IFRS 16 book",
        leaseSeq: 142,
        batchSeq: 12,
        importSeq: 31,
      });
    const sv = (
      kind: string,
      version: number,
      status: string,
      by: Who,
      eff: string,
      reason: string,
      data: unknown,
      created: string,
    ) => ({
      id: newId(),
      tenantId,
      kind,
      version,
      effectiveFrom: eff,
      status,
      reason,
      data,
      createdBy: u(by),
      createdAt: at(created),
      approvedBy: status === "approved" ? u(version === 1 ? by : "jean") : null,
      approvedAt: status === "approved" ? at(created) : null,
    });
    const policy = (short: string[]) => ({
      dayCount: "periodic",
      shortTermClasses: short,
      lowValueElection: true,
      lowValueThreshold: "5000",
      separateNonLeaseClasses: ["property"],
      capitalisationThreshold: "0",
    });
    await tx
      .insert(leaseSetupVersions)
      .values([
        sv(
          "gl",
          1,
          "approved",
          "aline",
          "2020-01-01",
          "Initial setup",
          { accounts: GL },
          "2026-03-02T09:00:00Z",
        ),
        sv(
          "policies",
          1,
          "approved",
          "aline",
          "2020-01-01",
          "Initial setup",
          policy(["equipment"]),
          "2026-03-02T09:10:00Z",
        ),
        sv(
          "policies",
          2,
          "in_review",
          "aline",
          "2026-11-01",
          "Short term exemption extended to vehicles",
          policy(["equipment", "vehicles"]),
          new Date(Date.now() - 20 * 60_000).toISOString(),
        ),
        sv(
          "curves",
          1,
          "approved",
          "aline",
          "2020-01-01",
          "Initial setup",
          {
            source: "Treasury IBR memo TM 2026 04",
            points: CURVE.map(([termYears, rate]) => ({
              currency: "USD",
              termYears,
              rate,
            })),
          },
          "2026-03-02T09:20:00Z",
        ),
        sv(
          "curves",
          2,
          "in_review",
          "eric",
          "2026-10-01",
          "Rate curve Oct 2026: 6 tenors changed",
          {
            source: "Treasury IBR memo TM 2026 31",
            points: CURVE_OCT.map(([termYears, rate]) => ({
              currency: "USD",
              termYears,
              rate,
            })),
          },
          new Date(Date.now() - 86_400_000).toISOString(),
        ),
      ]);
    const periodIds: Record<string, string> = {};
    await tx.insert(leasePeriods).values(
      ["2026-05", "2026-06", "2026-07", "2026-08", "2026-09", "2026-10"].map(
        (key) => {
          periodIds[key] = newId();
          const locked = key !== "2026-10";
          return {
            id: periodIds[key],
            tenantId,
            key,
            status: locked ? "locked" : "closing",
            lockedBy: locked ? u("aline") : null,
            lockedAt: locked ? at(`${key}-28T17:00:00Z`) : null,
            reopenLog: [],
          };
        },
      ),
    );

    // ── counterparties + leases + versions
    const cps = new Map(
      [...new Set(LEASES.map((l) => l.cp))].map((n) => [n, newId()]),
    );
    await tx
      .insert(leaseCounterparties)
      .values([...cps].map(([name, id]) => ({ id, tenantId, name })));
    const ids: Record<string, string> = {},
      books: string[] = [];
    for (const l of LEASES) {
      const id = (ids[l.code] = newId()),
        created =
          l.start && l.start < "2026-11-01"
            ? `${l.start}T09:00:00Z`
            : "2026-11-15T11:20:00Z";
      await tx
        .insert(leases)
        .values({
          id,
          tenantId,
          code: l.code,
          name: l.name,
          assetClass: l.cls,
          counterpartyId: cps.get(l.cp)!,
          entityId,
          location: l.name.split(",")[0],
          currency: "USD",
          ownerId: u(l.by),
          costCentre: "CC-4100",
          createdAt: at(created),
          updatedAt: at(created),
        });
      const rate = {
        value: l.rate ?? "",
        source: l.code === "LSE-0087" ? "override" : "curve",
        ...(l.code === "LSE-0087" && {
          reason:
            "Treasury memo TM 2026 31 sets a 10% IBR for 3 year property.",
        }),
      };
      const calc = l.liab
        ? {
            calcLiability: l.liab,
            calcRou: l.rou,
            calcChecksOk: true,
            calcAt: at(created),
            engineVersion: "leases-1.0.0",
          }
        : l.exempt
          ? {
              calcLiability: "0.00",
              calcRou: "0.00",
              calcChecksOk: true,
              calcAt: at(created),
              engineVersion: "leases-1.0.0",
            }
          : {};
      const base = {
        tenantId,
        leaseId: id,
        event: "initial",
        reason: "New lease",
        terms: terms(l),
        assessment: assessment(l),
        rate,
        createdBy: u(l.by),
        createdAt: at(created),
        ...calc,
      };
      const v1 = { ...base, id: newId(), n: 1, effectiveDate: l.start ?? null };
      if (l.st === "draft") {
        // returned by Jean (my submissions: "Attach the signed schedule of assets before resubmitting.")
        await tx
          .insert(leaseVersions)
          .values({
            ...v1,
            status: "returned",
            submittedBy: u(l.by),
            submittedAt: at("2026-11-24T10:00:00Z"),
            approverId: u("jean"),
            decidedBy: u("jean"),
            decidedAt: at("2026-11-25T09:00:00Z"),
            comments: [
              comment(
                u(l.by),
                "2026-11-24T10:00:00Z",
                "Submitted for review",
                "submit",
              ),
              comment(
                u("jean"),
                "2026-11-25T09:00:00Z",
                "Attach the signed schedule of assets before resubmitting.",
                "return",
              ),
            ],
          });
        continue;
      }
      if (l.st === "submitted") {
        await tx
          .insert(leaseVersions)
          .values({
            ...v1,
            status: "in_review",
            submittedBy: u(l.by),
            submittedAt: new Date(Date.now() - 2 * 3_600_000),
            approverId: u("aline"),
            comments: [
              comment(
                u(l.by),
                new Date(Date.now() - 2 * 3_600_000).toISOString(),
                "Submitted for review",
                "submit",
              ),
            ],
          });
        continue;
      }
      const decided = {
        status: "approved",
        submittedBy: u(l.by),
        submittedAt: at(created),
        approverId: u("jean"),
        decidedBy: u("jean"),
        decidedAt: at(created),
        comments: [
          comment(
            u("jean"),
            created,
            "Inputs agree to the signed contract.",
            "approve",
          ),
        ],
      };
      await tx.insert(leaseVersions).values({ ...v1, ...decided });
      books.push(id);
      if (l.st === "modified")
        await tx
          .insert(leaseVersions)
          .values({
            ...base,
            id: newId(),
            n: 2,
            event: "modification",
            effectiveDate: "2026-01-01",
            reason: "Four racks returned early, scope decrease 25%.",
            scopeDecrease: "0.25",
            rate: {
              value: "0.1",
              source: "override",
              reason: "Revised IBR at modification date.",
            },
            ...decided,
            decidedAt: at("2025-12-22T15:00:00Z"),
            createdAt: at("2025-12-20T10:00:00Z"),
          });
      if (l.st === "terminated")
        await tx
          .insert(leaseVersions)
          .values({
            ...base,
            id: newId(),
            n: 2,
            event: "termination",
            effectiveDate: "2026-01-31",
            reason: "Branch closed; lease surrendered early.",
            terminationPenalty: "0",
            ...decided,
            decidedAt: at("2026-01-20T10:00:00Z"),
          });
      if (l.code === "LSE-0087")
        // v2 extension in review (inbox: "Event · Extension LSE 0087", +2 years)
        await tx
          .insert(leaseVersions)
          .values({
            ...base,
            id: newId(),
            n: 2,
            event: "term",
            effectiveDate: "2027-06-30",
            reason: "Extension option exercised for 2 more years.",
            terms: { ...terms(l), endDate: "2031-12-31" },
            calcLiability: "49917.88",
            calcRou: "49917.88",
            status: "in_review",
            submittedBy: u("eric"),
            submittedAt: new Date(Date.now() - 3 * 3_600_000),
            approverId: u("aline"),
            createdBy: u("eric"),
            comments: [
              comment(
                u("eric"),
                new Date(Date.now() - 3 * 3_600_000).toISOString(),
                "Submitted for review",
                "submit",
              ),
            ],
          });
    }

    // ── journals: Sep / Aug posted, Jul reversal, Oct draft waiting for approval (balanced account totals of the mock)
    const batch = (
      code: string,
      period: string,
      status: string,
      type: string,
      erpRef: string | null,
      by: Who,
    ) => ({
      id: newId(),
      tenantId,
      code,
      period,
      type,
      status,
      erpRef,
      idempotencyKey: `${tenantId}:${code}`,
      createdBy: u(by),
      createdAt: at(`${period}-28T16:00:00Z`),
      ...(status === "posted" && {
        approvedBy: u("jean"),
        approvedAt: at(`${period}-28T16:30:00Z`),
        exportedAt: at(`${period}-28T16:40:00Z`),
        postedBy: u("jean"),
        postedAt: at(`${period}-28T17:00:00Z`),
      }),
    });
    const bs = [
      batch("JB-2026-10", "2026-10", "draft", "period", null, "aline"),
      batch(
        "JB-2026-09",
        "2026-09",
        "posted",
        "period",
        "SAP 5100004412",
        "aline",
      ),
      batch(
        "JB-2026-08",
        "2026-08",
        "posted",
        "period",
        "SAP 5100004201",
        "aline",
      ),
      batch(
        "JB-2026-07R",
        "2026-07",
        "posted",
        "reversal",
        "SAP 5100003990",
        "aline",
      ),
    ];
    await tx.insert(leaseJournalBatches).values(bs);
    const hq = ids["LSE-0012"];
    const line = (
      batchId: string,
      account: string,
      kind: string,
      debit: string,
      credit: string,
    ) => ({ tenantId, batchId, leaseId: hq, account, kind, debit, credit });
    const normal = (b: string) => [
      line(b, "depreciation_expense", "depreciation", "101233.84", "0"),
      line(b, "rou_accdep", "depreciation", "0", "101233.84"),
      line(b, "interest_expense", "interest", "69412.30", "0"),
      line(b, "lease_liability", "interest", "0", "69412.30"),
      line(b, "lease_liability", "payment", "412600.00", "0"),
      line(b, "cash_payable", "payment", "0", "412600.00"),
    ];
    await tx
      .insert(leaseJournalLines)
      .values([
        ...normal(bs[0].id),
        ...normal(bs[1].id),
        ...normal(bs[2].id),
        line(bs[3].id, "depreciation_expense", "depreciation", "0", "620.00"),
        line(bs[3].id, "rou_accdep", "depreciation", "620.00", "0"),
        line(bs[3].id, "interest_expense", "interest", "0", "620.00"),
        line(bs[3].id, "lease_liability", "interest", "620.00", "0"),
      ]);

    // ── Oct 2026 close: first four steps done, matching next
    const closeId = newId(),
      s = (id: string, status: string, doneAt?: string, note?: string) => ({
        id,
        status,
        ...(doneAt && { doneBy: u("aline"), doneAt }),
        ...(note && { note }),
      });
    await tx
      .insert(leaseCloseRuns)
      .values({
        id: closeId,
        tenantId,
        period: "2026-10",
        batchId: bs[0].id,
        startedBy: u("aline"),
        startedAt: at("2026-11-01T08:10:00Z"),
        steps: [
          s("cutoff", "done", "2026-11-01T08:12:00Z"),
          s("rates", "done", "2026-11-01T08:30:00Z"),
          s(
            "events",
            "warning",
            "2026-11-02T10:05:00Z",
            "LSE 0087 extension pending approval, booked in November.",
          ),
          s("generate", "done", "2026-11-02T10:20:00Z"),
          s("matching", "todo"),
          s("reconcile", "locked"),
          s("approve", "locked"),
          s("post", "locked"),
        ],
      });
    const pay = (
      code: string | null,
      vendor: string,
      expected: string,
      amount: string,
      i: number,
    ) => ({
      id: newId(),
      tenantId,
      closeId,
      date: "2026-10-31",
      vendor,
      amount,
      expected,
      reference: `AP-202610-${String(i + 1).padStart(3, "0")}`,
      leaseId: code ? (ids[code] ?? null) : null,
      match: expected === amount ? "matched" : "different",
    });
    await tx
      .insert(leaseActualPayments)
      .values([
        pay("LSE-0118", "Northgate Leasing", "24500.00", "24000.00", 0),
        pay(null, "Kivu Commercial", "18000.00", "18000.00", 1),
        pay("LSE-0121", "Lakeshore Microfinance", "12450.00", "12450.00", 2),
        pay("LSE-0133", "City Mall Rwanda", "1250.00", "1250.00", 3),
      ]);

    // ── books from the engine once the workers run (outbox → leases queue)
    await tx
      .insert(outbox)
      .values(
        books.map((leaseId) => ({
          id: newId(),
          tenantId,
          type: "leases.calculate",
          queue: "leases",
          payload: {
            tenantId,
            leaseId,
            versionId: null,
            mode: "books",
            requestedBy: null,
          },
          runAt: new Date(),
        })),
      );
    console.log(
      `seed leases: ${LEASES.length} leases, ${bs.length} batches, close 2026-10`,
    );
  });
}
