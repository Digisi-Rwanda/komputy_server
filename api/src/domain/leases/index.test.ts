import { describe, expect, it, test } from "vitest";
import { createHash } from "node:crypto";
import type { Principal } from "@/domain/auth/policy";
import {
  canDecideVersion,
  completeStepState,
  runDecision,
  sourceChecksumText,
  initialSteps,
  inForce,
  legacyRole,
  monthEnd,
  monthsBetween,
  monthKeys,
  nextMonthKey,
  registerStatus,
  termYears,
  type VersionLike,
} from ".";

const p = (o: Partial<Principal>): Principal => ({
  userId: "u",
  email: "",
  name: "",
  sessionId: "",
  mfa: true,
  staff: null,
  tenantId: "t",
  membershipId: null,
  workspaceRole: "member",
  services: { ecl: "none", leases: "none" },
  ...o,
});
const v = (o: Partial<VersionLike>): VersionLike => ({
  n: 1,
  status: "approved",
  event: "initial",
  effectiveDate: "2026-01-01",
  reason: "",
  createdBy: "a",
  submittedBy: "a",
  terms: { commencementDate: "2026-01-01", endDate: "2030-12-31" },
  assessment: {},
  rate: {},
  scopeDecrease: null,
  calcAt: null,
  calcChecksOk: null,
  ...o,
});

test("roles map onto the engine vocabulary", () => {
  expect(legacyRole(p({ workspaceRole: "admin" }))).toBe("administrator");
  expect(legacyRole(p({ services: { ecl: "none", leases: "preparer" } }))).toBe(
    "analyst",
  );
  expect(legacyRole(p({ services: { ecl: "none", leases: "poster" } }))).toBe(
    "poster",
  );
});
test("dates match the engine", () => {
  expect(monthEnd("2028-02")).toBe("2028-02-29");
  expect(nextMonthKey("2026-12")).toBe("2027-01");
  expect(monthsBetween("2026-01-31", "2026-02-28")).toBe(1);
  expect(termYears("2027-01-01", "2029-12-31")).toBe(3);
});
test("maker-checker", () => {
  expect(canDecideVersion("a", { createdBy: "a", submittedBy: "b" })).toBe(
    false,
  );
  expect(canDecideVersion("c", { createdBy: "a", submittedBy: "b" })).toBe(
    true,
  );
});
test("register status", () => {
  expect(registerStatus([v({ status: "draft" })], "2026-11-01")).toBe("draft");
  expect(
    registerStatus(
      [v({}), v({ n: 2, status: "in_review", event: "term" })],
      "2026-11-01",
    ),
  ).toBe("submitted");
  expect(
    registerStatus([v({ terms: { endDate: "2027-06-30" } })], "2026-11-01"),
  ).toBe("expiring");
  expect(
    registerStatus([v({}), v({ n: 2, event: "modification" })], "2026-11-01"),
  ).toBe("modified");
  expect(
    registerStatus([v({}), v({ n: 2, event: "termination" })], "2026-11-01"),
  ).toBe("terminated");
});
test("steps and setup in force", () => {
  const s = completeStepState(initialSteps(), "cutoff", "u", "now", "", true);
  expect([s[0].status, s[1].status]).toEqual(["warning", "todo"]);
  const vs = [
    { status: "approved", effectiveFrom: "2026-01-01", version: 1 },
    { status: "approved", effectiveFrom: "2026-10-01", version: 2 },
  ];
  expect(inForce(vs, "2026-09-30")?.version).toBe(1);
  expect(inForce(vs, "2025-01-01")?.version).toBe(1);
});

describe("runDecision (Run month-end)", () => {
  const ok = { errors: [], warnings: [] };
  it("completes automatic steps whose checks pass and skips done ones", () => {
    expect(runDecision("cutoff", "todo", ok)).toBe("complete");
    expect(runDecision("reconcile", "todo", ok)).toBe("complete");
    expect(runDecision("rates", "done", null)).toBe("skip");
    expect(runDecision("events", "warning", null)).toBe("skip");
  });
  it("stops for a person on warnings, errors and unresolved payments", () => {
    expect(runDecision("events", "todo", { errors: [], warnings: ["2 changes pending"] })).toBe("warning");
    expect(runDecision("rates", "todo", { errors: ["No approved curve"], warnings: [] })).toBe("blocked");
    expect(runDecision("matching", "todo", { errors: ["3 payments need a resolution"], warnings: [] })).toBe("payments");
  });
  it("queues journals when missing or stale, and never approves or posts by itself", () => {
    expect(runDecision("generate", "todo", null)).toBe("generate");
    expect(runDecision("generate", "done", null, true)).toBe("generate");
    expect(runDecision("generate", "done", null, false)).toBe("skip");
    expect(runDecision("approve", "todo", ok)).toBe("approval");
    expect(runDecision("post", "todo", ok)).toBe("post");
  });
});

test("monthKeys lists every month for the exchange rate check, across a year end", () => {
  expect(monthKeys("2026-11", "2027-02")).toEqual(["2026-11", "2026-12", "2027-01", "2027-02"]);
  expect(monthKeys("2027-03", "2027-02")).toEqual([]);
});

test("sourceChecksumText hashes to the same digest as the Python worker's json.dumps", () => {
  const sha = (s: string) => createHash("sha256").update(s).digest("hex");
  const text = sourceChecksumText([["01J0A", "c1", "m1"], ["01J0B", "c2", "m2"]], ["01FX1", "01FX2"]);
  expect(text).toBe('{"books": [["01J0A", "c1", "m1"], ["01J0B", "c2", "m2"]], "fx": ["01FX1", "01FX2"]}');
  expect(sha(text)).toBe("31e513659a9716e5efcb4030fc76e33464445624dcbde0f675718061ec7e1f76");
  expect(sha(sourceChecksumText([], []))).toBe("05fc2500a920b2a41b3f3d07079d1866b76b81fa5c6c60ed2a4ef41db8cef92d");
});
