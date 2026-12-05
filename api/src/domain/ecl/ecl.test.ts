import { describe, expect, it } from "vitest";
import {
  cancelMode,
  pdFlag,
  reconChecks,
  computeDecision,
  quotaRefusal,
  reviewRefusal,
  uiStatus,
  wizardStep,
} from "./index";

const ok = (kind: string, v = "ok", a = false) => ({
  kind,
  validationStatus: v,
  warningsAccepted: a,
});
const run = {
  status: "validated",
  locked: false,
  progressStarted: false,
  idleMs: 0,
};

describe("ecl domain", () => {
  it("maps statuses to the UI lifecycle", () => {
    expect(uiStatus("needs_review")).toBe("needs-review");
    expect(uiStatus("pd_running")).toBe("computing");
    expect(uiStatus("signed_off")).toBe("signed-off");
    expect(uiStatus("draft", { validating: true })).toBe("validating");
  });
  it("gates the wizard on accepted validations", () => {
    expect(wizardStep([])).toBe(2);
    expect(wizardStep([ok("PD", "warn")])).toBe(2);
    expect(wizardStep([ok("PD", "warn", true), ok("LGD")])).toBe(4);
    expect(wizardStep([ok("PD"), ok("LGD"), ok("EAD")])).toBe(6);
  });
  it("refuses compute until every file passed", () => {
    expect(computeDecision(run, [ok("PD"), ok("LGD")])).toMatchObject({
      code: "missing_uploads",
    });
    expect(
      computeDecision(run, [ok("PD"), ok("LGD"), ok("EAD", "warn")]),
    ).toMatchObject({ code: "warnings_not_accepted" });
    expect(computeDecision(run, [ok("PD"), ok("LGD"), ok("EAD")])).toEqual({
      dispatch: true,
    });
    expect(computeDecision({ ...run, status: "computing" }, [])).toEqual({
      dispatch: false,
    });
    expect(
      computeDecision({ ...run, status: "computing", idleMs: 3e5 }, []),
    ).toEqual({ dispatch: true });
    expect(computeDecision({ ...run, locked: true }, [])).toMatchObject({
      code: "run_locked",
    });
  });
  it("enforces quota and read-only state", () => {
    expect(quotaRefusal("active", 20, 19)).toBeNull();
    expect(quotaRefusal("active", 20, 20)).toMatchObject({
      code: "quota_exceeded",
    });
    expect(quotaRefusal("expired", null, 0)).toMatchObject({
      code: "service_read_only",
    });
  });
  it("blocks makers from signing their own run", () => {
    expect(reviewRefusal("sign_off", "needs_review", "u1", "u1")).toMatchObject(
      { code: "segregation_of_duties" },
    );
    expect(reviewRefusal("sign_off", "needs_review", "u1", "u2")).toBeNull();
    expect(reviewRefusal("resubmit", "needs_review", "u1", "u1")).toMatchObject(
      { code: "invalid_state" },
    );
  });
});

describe("cancelMode (N3)", () => {
  it("fails a queued run now, flags a running one, refuses anything else", () => {
    expect(cancelMode("queued")).toBe("now");
    for (const s of ["computing", "pd_running", "lgd_running", "ead_running"]) expect(cancelMode(s)).toBe("flag");
    for (const s of ["draft", "needs_review", "failed", "signed_off"]) expect(cancelMode(s)).toBeNull();
  });
});

describe("reconChecks (C1)", () => {
  it("maps engine and seeded rows to one shape", () => {
    const [e, l] = reconChecks([
      { name: "Loan count", expected: 60, actual: 60, difference: 0, passed: true, detail: "rows = loans" },
      { title: "Outstanding", passed: false, formula: "a = b", detail: [["Input", "1"]] },
    ]);
    expect(e).toEqual({ name: "Loan count", passed: true, expected: 60, actual: 60, difference: 0, detail: "rows = loans", formula: null, rows: [] });
    expect(l).toEqual({ name: "Outstanding", passed: false, expected: null, actual: null, difference: null, detail: null, formula: "a = b", rows: [["Input", "1"]] });
    expect(reconChecks(null)).toEqual([]);
  });
});

describe("pdFlag (N4)", () => {
  it("flags off-book and no-cure transitions", () => {
    expect(pdFlag(1, "offbooks")).toBe("EC-17");
    expect(pdFlag(2, 3)).toBe("EC-16");
    expect(pdFlag(3, 3)).toBe("EC-16");
    expect(pdFlag(2, 1)).toBeNull();
    expect(pdFlag(1, 2)).toBeNull();
  });
});
