// Zod request/response schemas for leases/register (owner: N3). Money/rates: use `decimal` from core/http/dto.
import { z } from "zod";
import { decimal, dto } from "@/core/http/dto";

const obj = z.record(z.string(), z.unknown());
const rev = z.coerce.number().int();
/** IFRS for SMEs Section 20: the applied class (engine), the reviewer's decision and the facts behind it. */
export const ClassificationOut = z.object({
  framework: z.string(), treatment: z.string().nullable(),
  applied: z.object({
    class: z.string(), suggested: z.string(), decided: z.boolean(), reasons: z.array(z.string()), inflationLinked: z.boolean(),
    /** 20.8: the changes the two sides agreed to on an operating lease, each with the class Komputy suggests from that date */
    changes: z.array(z.object({ n: z.number(), from: z.string(), event: z.string(), suggested: z.string(), reasons: z.array(z.string()) })),
    /** the change from which the books treat it as a finance lease, and the rate used (its fair value set it, or the company's rates) */
    changeFrom: z.number().nullable(), changeDate: z.string().nullable(), changeRate: z.string().nullable(), changeAtFairValue: z.boolean(),
  }).nullable(),
  decision: z.enum(["finance", "operating"]).nullable(), rationale: z.string(),
  facts: z.object({ transfersOwnership: z.boolean().optional(), specialised: z.boolean().optional(), economicLifeYears: z.number().nullable().optional(), fairValue: z.string().nullable().optional(), inflationLinked: z.boolean().optional(),
    changeFrom: z.number().nullable().optional(), changeFairValue: z.string().nullable().optional(), checkedTo: z.number().nullable().optional() }),
  decidedBy: z.string().nullable(), decidedAt: z.string().nullable(),
});
export const ClassifyIn = z.object({
  decision: z.enum(["finance", "operating"]).nullable(),
  rationale: z.string().max(2000).default(""),
  facts: z.object({
    transfersOwnership: z.boolean().optional(), specialised: z.boolean().optional(), inflationLinked: z.boolean().optional(),
    economicLifeYears: z.number().positive().max(200).nullable().optional(), fairValue: z.string().regex(/^\d+(\.\d+)?$/).nullable().optional(),
    // an operating lease that is a finance lease from an agreed change (the version's number), and the asset's fair value that day
    changeFrom: z.number().int().positive().nullable().optional(), changeFairValue: z.string().regex(/^\d+(\.\d+)?$/).nullable().optional(),
  }),
});
export class ClassifyDto extends dto(ClassifyIn) {}
export const ListQuery = z.object({
  view: z.enum(["all", "active", "drafts", "submitted", "expiring"]).default("all"),
  q: z.string().max(200).optional(), assetClass: z.string().max(32).optional(), status: z.string().max(16).optional(), savedViewId: z.string().max(26).optional(),
  // page is 1-based; without it the whole filtered register is returned (CSV export)
  page: z.coerce.number().int().min(1).optional(), pageSize: z.coerce.number().int().min(1).max(500).default(50),
});
export class ListQueryDto extends dto(ListQuery) {}
export class ViewDto extends dto(z.object({ name: z.string().max(120), query: z.string().max(2000).default(""), shared: z.boolean().default(false) })) {}
export class CounterpartyDto extends dto(z.object({ name: z.string().max(200), vendorRef: z.string().max(100).optional() })) {}
export class CreateDto extends dto(z.object({ name: z.string().max(200).default(""), assetClass: z.string().max(16).default("property"), counterpartyId: z.string().max(26).default(""), location: z.string().max(200).default(""), currency: z.string().max(3).default("") })) {}
export class PatchDto extends dto(z.object({ rev, lease: obj.optional(), version: obj.optional() })) {}
export class BulkSubmitDto extends dto(z.object({ items: z.array(z.object({ id: z.string().max(26), rev })).min(1).max(200), approverId: z.string().max(26), note: z.string().max(2000).default("") })) {}
export class RevDto extends dto(z.object({ rev })) {}
export class SubmitDto extends dto(z.object({ rev, approverId: z.string().max(26), note: z.string().max(2000).default("") })) {}
export class DecisionDto extends dto(z.object({ rev, approve: z.boolean(), text: z.string().max(2000).default(""), field: z.string().max(64).nullish() })) {}
export class RateOverrideDto extends dto(z.object({ rev, value: decimal, source: z.enum(["override", "implicit"]).default("override"), reason: z.string().max(2000) })) {}
export class RateQueryDto extends dto(z.object({ start: z.string().max(10), end: z.string().max(10) })) {}
export const EventIn = z.object({
  rev, event: z.enum(["index", "term", "modification", "termination", "sublease", "sublease_end", "impairment"]), effectiveDate: z.string().max(10), reason: z.string().max(2000).default(""),
  newAmount: decimal.optional(), newEndDate: z.string().max(10).optional(), rate: obj.optional(), scopeDecrease: decimal.optional(), terminationPenalty: decimal.optional(),
  // ending early a sale and leaseback that was not a sale (IFRS 16.103): the loan was paid off and the asset kept, or the buyer keeps it
  slbEnd: z.object({ outcome: z.enum(["kept", "sold"]), carryingAmount: decimal.optional(), carryingRate: decimal.optional() }).strict().optional(),
  // a sublease (IFRS 16 B58): the worker checks it and classifies it; classification is set only to differ from Komputy's suggestion
  sublease: z.object({
    sublessee: z.string().max(200), endDate: z.string().max(10), amount: decimal, frequency: z.enum(["monthly", "quarterly", "semiannual", "annual"]),
    timing: z.enum(["advance", "arrears"]), share: decimal.default("1"), escalationPct: decimal.default("0"), classification: z.enum(["finance", "operating"]).optional(),
    classificationReason: z.string().max(2000).default(""),
    // IFRS for SMEs: what the part sublet is worth on the day, for the rate implicit in a finance sublease (20.17)
    fairValue: decimal.optional(),
    // and what it will be worth when it comes back, if it ends before your own lease (unguaranteed residual value, 20.17(b))
    residualValue: decimal.optional(),
  }).strict().optional(),
  // a sublease that ended early: which one (its place in the lease's list) and what was paid on leaving (negative: paid to the sublessee)
  subleaseEnd: z.object({ index: z.number().int().min(0).max(999), fee: decimal.default("0") }).strict().optional(),
  // the leased asset written down (IAS 36), or an earlier loss taken back: what it is worth now or its loss, in the company's currency
  impairment: z.object({ basis: z.enum(["worth", "loss"]), amount: decimal, method: z.enum(["use", "sell"]).optional() }).strict().optional(),
});
export class EventDto extends dto(EventIn) {}
export class AddEventDto extends dto(EventIn.extend({ approverId: z.string().max(26) })) {}

/** Inflation (CPI) update: every active lease, with what it is linked to (from intake) and its rent today. */
export const CpiOut = z.array(z.object({
  id: z.string(), code: z.string(), name: z.string(), counterparty: z.string(), rev: z.number(), currency: z.string(), frequency: z.string().nullable(),
  steps: z.array(z.object({ from: z.string(), amount: z.string() })), baseAmount: z.string().nullable(), endDate: z.string().nullable(),
  linked: z.boolean(), indexName: z.string().nullable(), indexBase: z.string().nullable(), baseRent: z.string().nullable(), lastUpdate: z.string().nullable(), pending: z.boolean(),
}));
/** One effective date and reason for many leases; the client sends them in small groups (each lease is a calculation). */
export const CpiIn = z.object({
  effectiveDate: z.string().max(10), reason: z.string().min(3).max(2000), approverId: z.string().max(26),
  items: z.array(z.object({ id: z.string().max(26), rev, newAmount: decimal })).min(1).max(25),
});
export class CpiDto extends dto(CpiIn) {}



export const RegisterRow = z.object({
  id: z.string(), code: z.string(), name: z.string(), counterparty: z.string(), counterpartyId: z.string(), assetClass: z.string(), assetClassLabel: z.string(),
  entity: z.string(), location: z.string(), start: z.string().nullable(), end: z.string().nullable(), liability: decimal.nullable(), rouAsset: decimal.nullable(), rate: z.string().nullable(),
  status: z.enum(["draft", "submitted", "approved", "modified", "expiring", "terminated"]), exempt: z.string().nullable(), createdBy: z.string(), createdById: z.string(), updatedAt: z.string().nullable(), rev: z.number(),
  /** The lease's own currency; for one in another currency, the latest approved closing rate and the amounts at it (null without a rate). */
  currency: z.string(), fxRate: z.string().nullable(), liabilityHome: decimal.nullable(), rouHome: decimal.nullable(), onBooks: z.boolean(),
});
export const ListOut = z.object({
  items: z.array(RegisterRow), total: z.number(),
  /** In the functional currency (currency); leases in the currencies listed in untranslated have no closing rate yet and are left out. */
  totalLiability: decimal, currency: z.string(), untranslated: z.array(z.string()), counts: z.record(z.string(), z.number()),
});
export const ViewsOut = z.array(z.object({ id: z.string(), name: z.string(), query: z.string(), shared: z.boolean(), mine: z.boolean() }));
export const BulkSubmitOut = z.object({ submitted: z.array(z.object({ id: z.string(), rev: z.number() })), failed: z.array(z.object({ id: z.string(), message: z.string() })) });
export const CounterpartiesOut = z.array(z.object({ id: z.string(), name: z.string(), vendorRef: z.string().nullable() }));
export const IdOut = z.object({ id: z.string() });
export const CreatedOut = z.object({ id: z.string(), rev: z.number(), code: z.string() });
export const RevOut = z.object({ rev: z.number() });
export const CalcOut = z.object({ rev: z.number(), versionId: z.string(), liability: decimal.nullable(), rou: decimal.nullable(), checksOk: z.boolean(), computation: z.record(z.string(), z.unknown()).nullable() });
export const PreviewOut = z.object({ ok: z.boolean(), segment: z.record(z.string(), z.unknown()).nullable(), journals: z.array(z.record(z.string(), z.unknown())), sublease: z.record(z.string(), z.unknown()).nullable(), expense: z.object({ before: z.string(), after: z.string(), endDate: z.string(), loanReleased: z.string().optional() }).nullable(), impairment: z.record(z.string(), z.unknown()).nullable(), slbEnd: z.object({ outcome: z.enum(["kept", "sold"]), loan: z.string(), paid: z.string(), carryingAmount: z.string().nullable(), gain: z.string() }).nullable().optional() });
export const OkOut = z.object({ ok: z.literal(true) });
export const DupOut = z.array(z.object({ id: z.string(), code: z.string(), name: z.string() }));
export const RateOut = z.object({ value: z.string(), source: z.literal("curve"), curveVersion: z.number().nullable(), termYears: z.number() });
const Version = z.looseObject({ id: z.string(), n: z.number(), status: z.string(), event: z.string() });
export const LeaseOut = z.looseObject({ id: z.string(), code: z.string(), name: z.string(), rev: z.number(), status: z.string(), versions: z.array(Version), docs: z.array(z.looseObject({ id: z.string() })) });
export const VersionsOut = z.array(Version);
/** lease_books row (engine build_schedule / group_schedule): every amount is a 2dp decimal string. */
export const ScheduleRow = z.looseObject({
  month: z.string(), periodEnd: z.string(), hasEvent: z.boolean(), liabOpening: decimal, liabClosing: decimal, rouOpening: decimal, rouClosing: decimal,
  interest: decimal, payments: decimal, depreciation: decimal, additions: decimal.optional(), remeasurement: decimal.optional(), derecognised: decimal.optional(),
});
export const JournalLine = z.looseObject({ month: z.string(), date: z.string(), kind: z.string(), memo: z.string(), account: z.string(), debit: decimal, credit: decimal });
export const ScheduleOut = z.object({ exempt: z.boolean().nullable(), engineVersion: z.string().nullable(), computedAt: z.string().nullable(), monthly: z.array(ScheduleRow), annual: z.array(ScheduleRow), journals: z.array(JournalLine) });
export const AuditOut = z.array(z.object({ at: z.string(), actorId: z.string().nullable(), actor: z.string(), initials: z.string(), action: z.string(), object: z.string(), service: z.literal("Leases") }));

export const DocOut = z.object({ id: z.string(), sha256: z.string(), rev: z.number() });
export const UrlOut = z.object({ url: z.string() });
