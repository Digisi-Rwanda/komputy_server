import { expect, test } from "vitest";
import { applyPatch, approveBlock, counts, providers, type Item } from "./intake-logic";

const item = (o: Partial<Item> = {}): Item => ({
  id: "1", ref: "HQ", name: "HQ", status: "needs_review", documentId: null, fileName: null, leaseId: null, issues: [],
  fields: { name: { value: "HQ", source: "ai", page: 1, quote: "HQ", confidence: "high" }, lessor: { value: "Acme", source: "ai", confidence: "low" } },
  arrays: { payments: [{ amount: { value: "100", source: "ai", confidence: "low" }, from: { value: "2027-01-01", source: "ai", confidence: "high", page: 2 } }], options: [], components: [] },
  ...o,
});

test("approval is blocked by errors and unconfirmed low-confidence fields", () => {
  expect(approveBlock(item({ issues: [{ field: "end_date", level: "error", message: "End date must be after commencement." }] }))).toMatch(/Fix 1 error first/);
  expect(approveBlock(item())).toMatch(/lessor, payments\[0\]\.amount/);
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
  expect(counts([{ status: "ready" }, { status: "ready" }, { status: "created" }, { status: "extracting" }, { status: null }])).toEqual({ ready: 2, needs_review: 0, error: 0, approved: 0, created: 1 });
});

test("providers: cloudflare needs account and token, anthropic needs its key", () => {
  expect(providers({})).toEqual({ cloudflare: false, anthropic: false });
  expect(providers({ CF_ACCOUNT_ID: "a" })).toEqual({ cloudflare: false, anthropic: false });
  expect(providers({ CF_ACCOUNT_ID: "a", CF_AI_TOKEN: "t", ANTHROPIC_API_KEY: "k" })).toEqual({ cloudflare: true, anthropic: true });
});
