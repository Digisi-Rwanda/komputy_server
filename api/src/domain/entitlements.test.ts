import { expect, test } from "vitest";
import { daysLeft } from "./entitlements";

const at = (trialEndsAt: string | null) => ({ trialEndsAt }) as Parameters<typeof daysLeft>[0];
const today = new Date("2026-11-18T10:00:00Z");

test("trial days left never go negative", () => {
  expect(daysLeft(at("2026-11-16T00:00:00Z"), today)).toBe(0); // ended two days ago
  expect(daysLeft(at("2026-11-18T23:00:00Z"), today)).toBe(1); // ends later today
  expect(daysLeft(at("2026-11-25T10:00:00Z"), today)).toBe(7);
  expect(daysLeft(at(null), today)).toBe(null);
});
