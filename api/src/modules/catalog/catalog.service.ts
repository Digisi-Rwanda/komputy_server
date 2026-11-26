import { Injectable } from "@nestjs/common";
import { eq } from "drizzle-orm";
import { catalog } from "@/db/schema";
import { TxService } from "@/core/db/tx";

/** Komputy Product Suite v1.0 (original lib/services.ts): IFRS 9 and IFRS 16 live, two coming soon. */
export const SERVICES = [
  { id: "ecl", name: "Expected Credit Loss", short: "ECL", standard: "IFRS 9", description: "Model, calculate and report credit losses in compliance with IFRS 9.", live: true },
  { id: "leases", name: "Lease Accounting", short: "Leases", standard: "IFRS 16", description: "Account for leases, measure lease liabilities and right of use assets, and generate compliant reporting under IFRS 16.", live: true },
  { id: "credit-score", name: "Credit Risk & Scoring", short: "Credit score", standard: "Credit Score Modeling", description: "Build, calibrate and deploy credit scorecards to support credit assessment, pricing and portfolio monitoring.", live: false },
  { id: "ifrs17", name: "Insurance Contracts", short: "IFRS 17", standard: "IFRS 17", description: "Measure, account for and report insurance contracts in compliance with IFRS 17.", live: false },
] as const;
// Fallback copy when nothing is published yet (original data/content pricing.plans).
const FALLBACK_TRIAL = [["Expected Credit Loss", "3 runs · 5,000 loans/run · 14 days"], ["Lease Accounting", "10 leases · 1 entity · 14 days"]];

type Pkg = { name: string; price: string; unit: string; detail: string; cta: string; featured: boolean; features?: string[] };

/** Read side of the catalog (the staff editor + publish is platform/N4). */
@Injectable()
export class CatalogService {
  constructor(private readonly tx: TxService) {}

  private async published() {
    const [c] = await this.tx.run((tx) => tx.select({ published: catalog.published, at: catalog.publishedAt }).from(catalog).where(eq(catalog.id, "main")), { tenantId: null });
    return { p: (c?.published ?? {}) as { packages?: Pkg[]; trialDefaults?: [string, string][]; services?: { name: string; status: string }[] }, at: c?.at ?? null };
  }

  async get() {
    const { p, at } = await this.published();
    return { services: SERVICES.map((s) => ({ ...s })), packages: (p.packages ?? []).map((x) => ({ ...x, features: x.features ?? [] })), trialDefaults: p.trialDefaults ?? FALLBACK_TRIAL, publishedAt: at?.toISOString() ?? null };
  }

  /** Public pricing (original publishedPlans): first three non-trial packages, features joined into the detail line. */
  async plans() {
    const { p } = await this.published();
    return (p.packages ?? []).filter((x) => x.name !== "Trial").slice(0, 3).map(({ name, price, unit, detail, cta, featured, features }) => ({ name, price, unit, detail: features?.filter(Boolean).join(" · ") || detail, cta, featured }));
  }
}
