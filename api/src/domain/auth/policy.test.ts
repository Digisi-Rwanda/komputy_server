import { expect, test } from "vitest";
import { ACTIONS, can, canApprove, canChangeRole, idleExpired, type Principal } from "./policy";

const base: Principal = { userId: "u", email: "u@x.rw", name: "U", sessionId: "s", mfa: true, staff: null, tenantId: "t", membershipId: "m", workspaceRole: "member", services: { ecl: "analyst", leases: "none" } };
const as = (o: Partial<Principal>): Principal => ({ ...base, ...o });

const member = as({}), admin = as({ workspaceRole: "admin" }), owner = as({ workspaceRole: "owner" });
const outsider = as({ tenantId: null, membershipId: null, workspaceRole: null });
const staff = { admin: as({ staff: "admin", workspaceRole: null }), sales: as({ staff: "sales", workspaceRole: null }), support: as({ staff: "support", workspaceRole: null }) };

// Exhaustive expectations: every action must appear, so a new rule without a test fails here.
const EXPECT: Record<string, Principal[]> = {
  "workspace.view": [member, admin, owner], "notifications.manage": [member, admin, owner], "access.request": [member, admin, owner], "activity.view": [member, admin, owner],
  "workspace.update": [admin, owner], "members.view": [admin, owner], "members.manage": [admin, owner], "invites.manage": [admin, owner], "security.manage": [admin, owner],
  "requests.decide": [admin, owner], "audit.view": [admin, owner], "services.request": [admin, owner], "support.decide": [admin, owner],
  "ownership.transfer": [owner], "workspace.close": [owner],
  "ecl.view": [member, admin, owner], "ecl.prepare": [member, admin, owner], "ecl.review": [admin, owner],
  "leases.view": [admin, owner], "leases.prepare": [admin, owner], "leases.review": [admin, owner], "leases.post": [admin, owner],
  "platform.view": [staff.admin, staff.sales, staff.support], "pipeline.manage": [staff.admin, staff.sales], "entitlements.propose": [staff.admin, staff.sales],
  "entitlements.change": [staff.admin], "tenants.manage": [staff.admin], "users.manage": [staff.admin], "staff.manage": [staff.admin], "catalog.publish": [staff.admin],
  "engine.promote": [staff.admin], "support.request": [staff.admin, staff.support], "notes.write": [staff.admin, staff.sales, staff.support],
};
const everyone = [member, admin, owner, outsider, staff.admin, staff.sales, staff.support];

test("every action has expectations", () => expect(Object.keys(EXPECT).sort()).toEqual([...ACTIONS].sort()));
test("matrix", () => {
  for (const a of ACTIONS) for (const p of everyone) expect(can(p, a), `${a} for ${p.staff ?? p.workspaceRole ?? "outsider"}`).toBe(EXPECT[a].includes(p));
});
test("role changes", () => {
  expect(canChangeRole(admin, { workspaceRole: "member", userId: "x" }, "admin")).toBe(true);
  expect(canChangeRole(admin, { workspaceRole: "owner", userId: "x" }, "member"), "owner role is untouchable").toBe(false);
  expect(canChangeRole(owner, { workspaceRole: "admin", userId: "x" }, "owner"), "ownership goes through transfer").toBe(false);
  expect(canChangeRole(member, { workspaceRole: "member", userId: "x" }, "admin")).toBe(false);
});
test("service roles and segregation of duties", () => {
  const eclReviewer = as({ services: { ecl: "reviewer", leases: "poster" } }), viewer = as({ services: { ecl: "viewer", leases: "viewer" } });
  expect(can(eclReviewer, "ecl.review")).toBe(true);
  expect(can(eclReviewer, "leases.review")).toBe(true);
  expect(can(eclReviewer, "leases.post") && !can(as({ services: { ecl: "none", leases: "reviewer" } }), "leases.post"), "only posters post").toBe(true);
  expect(can(viewer, "ecl.view") && !can(viewer, "ecl.prepare") && can(viewer, "leases.view") && !can(viewer, "leases.prepare"), "viewers read only").toBe(true);
  expect(canApprove(base, "u"), "no self-approval").toBe(false);
  expect(canApprove(base, "other")).toBe(true);
});
test("an idle session ends 35 minutes after its last refresh", () => {
  const at = new Date("2026-12-18T10:00:00Z"), after = (min: number) => new Date(at.getTime() + min * 60_000);
  expect(idleExpired(at, after(34))).toBe(false);
  expect(idleExpired(at, after(36))).toBe(true);
});
