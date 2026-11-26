import { describe, expect, it } from "vitest";
import { isEmail, passwordOk, strength } from "./password";

describe("password rules (original lib/password.ts)", () => {
  it("rejects short, common and weak passwords", () => {
    expect(passwordOk("short1A")).toBe(false);
    expect(passwordOk("Komputy2026")).toBe(false); // common list, and < 12
    expect(strength("komputy2026").score).toBe(0);
  });
  it("accepts long mixed passwords", () => {
    expect(passwordOk("Kivu-Bank-2026!")).toBe(true);
  });
  it("validates emails", () => {
    expect(isEmail("a.mugisha@kivubank.rw")).toBe(true);
    expect(isEmail("nope@x")).toBe(false);
  });
});
