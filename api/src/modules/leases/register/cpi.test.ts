import { expect, test } from "vitest";
import { byIndex, byPct, rentOn } from "./cpi";

test("the rent in force is the latest reset on or before the date", () => {
  const terms = { paymentRule: { amount: "1000", amountSteps: [{ from: "2028-01-01", amount: "1100" }, { from: "2027-01-01", amount: "1050" }] } };
  expect(rentOn(terms, "2026-06-30")).toBe("1000");
  expect(rentOn(terms, "2027-01-01")).toBe("1050");
  expect(rentOn(terms, "2029-03-01")).toBe("1100");
  expect(rentOn({ paymentRule: null }, "2027-01-01")).toBeNull();
});

test("CPI rent follows the index from the base, or a percentage from today's rent", () => {
  expect(byIndex("1000", "120", "126")).toBe("1050.00");
  expect(byIndex("1000", "0", "126")).toBeNull();
  expect(byPct("1000", "4.7")).toBe("1047.00");
  expect(byPct("1234.56", "3")).toBe("1271.60");
  expect(byPct("1000", "-2")).toBe("980.00");
  expect(byPct("1000", "x")).toBeNull();
});
