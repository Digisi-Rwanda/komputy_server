import { describe, expect, it } from "vitest";
import {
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
