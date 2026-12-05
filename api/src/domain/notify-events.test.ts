import { describe, expect, it, test } from "vitest";
import { channels, modernHref } from "./notify-events";

const p = (matrix: Record<string, boolean>, mutedKinds: string[] = [], digest = "daily") => ({ matrix, mutedKinds, digest });
test("defaults apply without prefs", () => expect(channels("joined", "workspace")).toEqual({ app: true, email: false }));
test("security is locked on", () => expect(channels("pw", "security", p({ "pw:app": false, "pw:email": false }, ["security"]))).toEqual({ app: true, email: true }));
test("muted kind hides in-app", () => expect(channels("requests", "access", p({}, ["access"])).app).toBe(false));
test("matrix off wins over default", () => expect(channels("role", "workspace", p({ "role:email": false })).email).toBe(false));
test("non-urgent email waits for digest", () => {
  expect(channels("invites", "workspace", p({ "invites:email": true })).email).toBe(false);
  expect(channels("invites", "workspace", p({ "invites:email": true }, [], "off")).email).toBe(true);
});

describe("modernHref (G6)", () => {
  it("maps old stored links to the new routes", () => {
    expect(modernHref("/admin/services")).toBe("/admin/plan");
    expect(modernHref("/ecl/runs/RUN-0141/summary", new Map([["RUN-0141", "01ABC"]]))).toBe("/ecl/runs/01ABC");
    expect(modernHref("/ecl/runs/01XYZ/summary")).toBe("/ecl/runs/01XYZ");
    expect(modernHref("/leases/01L")).toBe("/leases/01L");
  });
});
