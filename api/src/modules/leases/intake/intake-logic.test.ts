import { expect, test } from "vitest";
import { applyPatch, approveBlock, counts, eventOf, pctRatio, providers, type Item } from "./intake-logic";

const item = (o: Partial<Item> = {}): Item => ({
  id: "1", ref: "HQ", name: "HQ", status: "needs_review", action: "create", documentId: null, fileName: null, leaseId: null, waitsFor: null, issues: [],
  fields: { name: { value: "HQ", source: "ai", page: 1, quote: "HQ", confidence: "high" }, lessor: { value: "Acme", source: "ai", confidence: "low" } },
  arrays: { payments: [{ amount: { value: "100", source: "ai", confidence: "low" }, from: { value: "2027-01-01", source: "ai", confidence: "high", page: 2 } }], options: [], components: [] },
  ...o,
});

test("only errors block approval; low confidence is a preview hint", () => {
  expect(approveBlock(item({ issues: [{ field: "end_date", level: "error", message: "End date must be after commencement." }] }))).toMatch(/Fix 1 error first/);
  expect(approveBlock(item())).toBeNull();
  expect(approveBlock(item({ action: "amend", status: "waiting", waitsFor: "2" }))).toMatch(/waits for its lease/);
  expect(approveBlock(item({ status: "error", message: "AI is off" }))).toBe("AI is off");
  const ok = applyPatch(item(), { fields: { lessor: "Acme" }, arrays: { payments: [{ amount: "100", from: "2027-01-01" }] } });
  expect(approveBlock(item(ok))).toBeNull();
});

test("edits become user values; unchanged confident cells keep their evidence", () => {
  const { fields, arrays } = applyPatch(item(), { fields: { name: " Head office " }, arrays: { payments: [{ amount: "120", from: "2027-01-01" }] } });
  expect(fields.name).toEqual({ value: "Head office", source: "user" });
  expect(fields.lessor.source).toBe("ai");
  expect(arrays.payments[0].amount).toEqual({ value: "120", source: "user" });
  expect(arrays.payments[0].from.page).toBe(2);
  expect(() => applyPatch(item(), { fields: { bogus: "x" } })).toThrow(/Unknown field/);
  expect(() => applyPatch(item(), { arrays: { options: [{ colour: "red" }] } })).toThrow(/Unknown options column/);
});

test("counts per status", () => {
  expect(counts([{ status: "ready" }, { status: "ready" }, { status: "created" }, { status: "extracting" }, { status: null }])).toEqual({ ready: 2, needs_review: 0, error: 0, approved: 0, created: 1, waiting: 0 });
});

test("providers: cloudflare needs account and token, anthropic needs its key", () => {
  expect(providers({})).toEqual({ cloudflare: false, anthropic: false });
  expect(providers({ CF_ACCOUNT_ID: "a" })).toEqual({ cloudflare: false, anthropic: false });
  expect(providers({ CF_ACCOUNT_ID: "a", CF_AI_TOKEN: "t", ANTHROPIC_API_KEY: "k" })).toEqual({ cloudflare: true, anthropic: true });
});

test("an amendment becomes the lease event the engine needs for that kind of change", () => {
  const f = (o: Record<string, string>) => item({ action: "amend", fileName: "addendum.pdf", fields: Object.fromEntries(Object.entries(o).map(([k, v]) => [k, { value: v, source: "ai" as const }])) });
  expect(eventOf(f({ change_kind: "index", effective_date: "2028-01-01", new_rent: "1050.00", new_end_date: "2030-12-31" }), 3))
    .toEqual({ rev: 3, event: "index", effectiveDate: "2028-01-01", reason: "Per addendum.pdf", newAmount: "1050.00" });
  expect(eventOf(f({ change_kind: "modification", effective_date: "2028-01-01", new_rent: "500", space_reduction_pct: "14.3", change_summary: "Floor 3 handed back" }), 1))
    .toEqual({ rev: 1, event: "modification", effectiveDate: "2028-01-01", reason: "Floor 3 handed back", newAmount: "500", scopeDecrease: "0.143" });
  expect(eventOf(f({ change_kind: "termination", effective_date: "2028-06-30", new_rent: "9", termination_penalty: "2000" }), 1))
    .toEqual({ rev: 1, event: "termination", effectiveDate: "2028-06-30", reason: "Per addendum.pdf", terminationPenalty: "2000" });
  expect(eventOf(f({ change_kind: "term", effective_date: "2028-01-01", new_end_date: "2032-12-31" }), 2)).toMatchObject({ event: "term", newEndDate: "2032-12-31" });
  expect(() => eventOf(f({ effective_date: "2028-01-01" }), 1)).toThrow(/type of change/);
  expect([pctRatio("40"), pctRatio("12.5"), pctRatio("0.5"), pctRatio("100")]).toEqual(["0.4", "0.125", "0.005", "1"]);
});
