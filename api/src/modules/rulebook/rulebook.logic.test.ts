import { describe, expect, it } from "vitest";
import { approveProblem, inForce, upcoming } from "./rulebook.logic";

const r = (key: string, version: number, effectiveFrom: string, change = version === 1 ? "new" : "amend", status = "approved") => ({ key, version, effectiveFrom, change, status });

describe("rulebook", () => {
  const rows = [
    r("short_term", 1, "2019-01-01"), r("short_term", 2, "2029-01-01"), r("slb", 1, "2019-01-01"), r("slb", 2, "2024-01-01"),
    r("old", 1, "2019-01-01"), r("old", 2, "2026-01-01", "withdraw"), r("draft_only", 1, "2019-01-01", "new", "draft"),
  ];
  it("picks the version in force on a date", () => {
    expect(inForce(rows, "2026-12-10").map((x) => `${x.key}@${x.version}`)).toEqual(["short_term@1", "slb@2"]);
    expect(inForce(rows, "2025-06-30").map((x) => `${x.key}@${x.version}`)).toEqual(["old@1", "short_term@1", "slb@2"]);
    expect(inForce(rows, "2029-01-01").find((x) => x.key === "short_term")?.version).toBe(2);
  });
  it("lists what's coming", () => {
    expect(upcoming(rows, "2026-12-10").map((x) => `${x.key}@${x.version}`)).toEqual(["short_term@2"]);
  });
  it("only approves sensible drafts", () => {
    expect(approveProblem(rows, r("short_term", 3, "2030-01-01", "amend", "draft"))).toBeNull();
    expect(approveProblem(rows, r("short_term", 3, "2030-01-01", "new", "draft"))).toMatch(/already exists/);
    expect(approveProblem(rows, r("brand_new", 1, "2030-01-01", "amend", "draft"))).toMatch(/no approved/);
    expect(approveProblem(rows, r("short_term", 1, "2019-01-01"))).toMatch(/Only a draft/);
  });
});
