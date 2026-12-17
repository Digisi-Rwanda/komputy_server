import { describe, expect, it } from "vitest";
import { financeSubleaseBlocks } from "./leases-register.service";

const sub = { framework: "SMES", classification: "finance", start: "2026-01-01", endDate: "2027-06-30", sublessee: "Cafe" };
const vs = (subs: object[]) => [
  { status: "approved", n: 1, effectiveDate: "2025-01-01", terms: {} },
  { status: "approved", n: 2, effectiveDate: "2025-07-01", terms: {} },
  { status: "approved", n: 3, effectiveDate: "2026-01-01", terms: { subleases: subs } },
];

describe("a class decision while part of the lease is sublet under a finance lease (IFRS for SMEs 20.17)", () => {
  it("lets the lease stay a finance lease", () => {
    expect(financeSubleaseBlocks(vs([sub]), "finance", null)).toBeNull();
  });
  it("refuses an operating lease, or leaving it to Komputy's suggestion", () => {
    expect(financeSubleaseBlocks(vs([sub]), "operating", null)).toContain("Cafe");
    expect(financeSubleaseBlocks(vs([sub]), null, null)).toContain("stay a finance lease");
  });
  it("refuses a finance lease that becomes operating while the sublease runs, not after it ended", () => {
    expect(financeSubleaseBlocks(vs([sub]), "finance", 2)).toContain("Cafe"); // operating from 2025-07-01, before the sublease even started
    const later = [...vs([sub]), { status: "approved", n: 4, effectiveDate: "2026-07-01", terms: { subleases: [sub] } }];
    expect(financeSubleaseBlocks(later, "finance", 4)).toContain("Cafe");
    const ended = [...vs([{ ...sub, ended: "2026-06-01" }]), { status: "approved", n: 4, effectiveDate: "2026-07-01", terms: { subleases: [{ ...sub, ended: "2026-06-01" }] } }];
    expect(financeSubleaseBlocks(ended, "finance", 4)).toBeNull();
  });
  it("allows an operating lease that became a finance lease before the sublease started", () => {
    expect(financeSubleaseBlocks(vs([sub]), "operating", 2)).toBeNull();
  });
  it("ignores operating subleases and ones entered under IFRS 16", () => {
    expect(financeSubleaseBlocks(vs([{ ...sub, classification: "operating" }, { ...sub, framework: undefined }]), "operating", null)).toBeNull();
  });
});
