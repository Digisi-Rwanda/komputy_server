import { expect, test } from "vitest";
import { channels } from "./notify-events";

const p = (matrix: Record<string, boolean>, mutedKinds: string[] = [], digest = "daily") => ({ matrix, mutedKinds, digest });
test("defaults apply without prefs", () => expect(channels("joined", "workspace")).toEqual({ app: true, email: false }));
test("security is locked on", () => expect(channels("pw", "security", p({ "pw:app": false, "pw:email": false }, ["security"]))).toEqual({ app: true, email: true }));
test("muted kind hides in-app", () => expect(channels("requests", "access", p({}, ["access"])).app).toBe(false));
test("matrix off wins over default", () => expect(channels("role", "workspace", p({ "role:email": false })).email).toBe(false));
test("non-urgent email waits for digest", () => {
  expect(channels("invites", "workspace", p({ "invites:email": true })).email).toBe(false);
  expect(channels("invites", "workspace", p({ "invites:email": true }, [], "off")).email).toBe(true);
});
