// Zod request/response schemas for leases/reports (owner: N3). Money/rates: use `decimal` from core/http/dto.
import { z } from "zod";
import { decimal, dto } from "@/core/http/dto";

export const REPORT_KINDS = ["roll_forward", "maturity", "current_split", "disclosure", "close_checklist"] as const;
export class ReportDto extends dto(z.object({ kind: z.enum(REPORT_KINDS), period: z.string().max(7) })) {}
const NoteTable = z.object({ title: z.string().optional(), columns: z.array(z.string()), rows: z.array(z.object({ label: z.string(), values: z.array(z.string()), kind: z.string().optional() })) });
/** IFRS 16 notes for the financial year to a month (worker leases/disclosures.py). */
export const NotesOut = z.object({
  period: z.string(), periodEnd: z.string(), fyFrom: z.string(), priorPeriodEnd: z.string(), currency: z.string(), framework: z.string().default("IFRS"), ifrs18: z.object({ from: z.string(), applies: z.boolean(), firstYear: z.boolean(), early: z.boolean() }).nullable().optional(), leases: z.number(), exemptLeases: z.number(),
  warnings: z.array(z.string()),
  notes: z.array(z.object({ id: z.string(), title: z.string(), refs: z.string(), text: z.array(z.string()), tables: z.array(NoteTable) })),
  checklist: z.array(z.object({ item: z.string(), label: z.string(), refs: z.string(), status: z.enum(["included", "manual"]), note: z.string() })),
});
export class PortfolioQueryDto extends dto(z.object({ period: z.string().regex(/^\d{4}-\d{2}$/).optional() })) {}
/** workers/leases/reports.py portfolio(): every amount is a 2dp decimal string. */
const PortfolioRow = z.looseObject({
  id: z.string(), code: z.string(), name: z.string(), counterparty: z.string(), assetClass: z.string(), entity: z.string(), start: z.string().nullable(), end: z.string().nullable(),
  liability: decimal.nullable(), rouAsset: decimal.nullable(), current: decimal.nullable(), nonCurrent: decimal.nullable(), rate: z.string().nullable(), status: z.string(),
  exempt: z.string().nullable(), createdBy: z.string(), currency: z.string(), verificationFailed: z.boolean(), updatedAt: z.string(),
});
export const PortfolioOut = z.object({
  period: z.string(), currency: z.string(), register: z.array(PortfolioRow),
  overview: z.object({
    liability: decimal, rou: decimal, current: decimal, nonCurrent: decimal, due30: decimal, due30Count: z.number(), due30First: z.string().nullable().default(null), expiring12: z.number(), active: z.number(), entities: z.number(),
    byClass: z.array(z.tuple([z.string(), decimal])),
    rollForward: z.array(z.object({ label: z.string(), value: decimal, kind: z.literal("total").optional() })),
    /** [leaseId, code, name, counterparty, end, liability] */
    expiries: z.array(z.tuple([z.string(), z.string(), z.string(), z.string(), z.string(), decimal])),
    maturity: z.array(z.tuple([z.string(), decimal])), rouByClass: z.array(z.tuple([z.string(), decimal, decimal])),
    depreciationYtd: decimal, interestYtd: decimal, paymentsYtd: decimal, fyFrom: z.string(), untranslated: z.array(z.string()).default([]),
  }),
});
export const KindsOut = z.array(z.object({ kind: z.enum(REPORT_KINDS), label: z.string(), description: z.string() }));
export const QueuedOut = z.object({ queued: z.literal(true), fileId: z.string() });
export const ReportsOut = z.array(z.object({ id: z.string(), fileName: z.string(), kind: z.string().nullable(), period: z.string().nullable(), size: z.number().nullable(), createdBy: z.string().nullable(), createdAt: z.string().nullable() }));
export const UrlOut = z.object({ url: z.string() });

/** N6 overview in one call (shape agreed with the web adapter). Money: decimal strings; last* = the prior month; rundown = 36 month ends from the period. */
const Step = z.object({ id: z.string(), status: z.string(), doneBy: z.string().nullish(), doneAt: z.string().nullish(), note: z.string().nullish() });
export const DashboardOut = z.object({
  currency: z.string(),
  totals: z.object({ liability: decimal, rou: decimal, lastLiability: decimal.nullable(), lastRou: decimal.nullable(), active: z.number().int(), limit: z.number().int().nullable() }),
  rundown: z.array(z.object({ month: z.string(), liability: decimal, rou: decimal })),
  /** Rent due in the next 30 days on every lease, expensed ones included: total, leases paying, first due date (ISO). */
  next30: z.object({ amount: decimal, count: z.number().int(), due: z.string().nullable() }),
  /** Lease currencies left out of the totals until their exchange rates are in Settings (IAS 21). */
  untranslated: z.array(z.string()).default([]),
  expiring: z.array(z.object({ id: z.string(), code: z.string(), name: z.string(), counterparty: z.string(), end: z.string(), liability: decimal })),
  period: z.object({ key: z.string(), status: z.string(), started: z.boolean(), steps: z.array(Step) }).nullable(),
  inbox: z.object({ waiting: z.number().int(), submitted: z.number().int() }),
});
