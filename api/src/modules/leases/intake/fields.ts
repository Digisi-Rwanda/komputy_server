// Lease intake field model (LEASE_INTAKE_API.md). Mirrors workers/src/komputy_workers/leases/intake/__init__.py: change both.
const FREQ = ["monthly", "quarterly", "semiannual", "annual"];
type Kind = "text" | "date" | "money" | "pct" | "enum" | "bool";
export type FieldDef = { key: string; label: string; group: string; required: boolean; kind: Kind; options?: string[] };

const f = (key: string, label: string, group: string, required: boolean, kind: Kind, options?: string[]): FieldDef => ({ key, label, group, required, kind, ...(options && { options }) });
export const FIELDS: FieldDef[] = [
  f("lease_ref", "Lease reference", "contract", false, "text"),
  f("name", "Lease name", "contract", true, "text"),
  f("entity", "Entity", "contract", false, "text"),
  f("cost_centre", "Cost centre", "contract", false, "text"),
  f("asset_class", "Asset class", "contract", true, "enum", ["property", "vehicles", "equipment", "it", "land"]),
  f("lessor", "Lessor", "contract", true, "text"),
  f("location", "Location", "contract", false, "text"),
  f("currency", "Currency", "contract", true, "text"),
  f("commencement_date", "Commencement date", "terms", true, "date"),
  f("end_date", "End date", "terms", true, "date"),
  f("frequency", "Payment frequency", "payments", true, "enum", FREQ),
  f("timing", "Payment timing", "payments", true, "enum", ["advance", "arrears"]),
  f("rent_free_months", "Rent free months", "payments", false, "text"),
  f("escalation_pct", "Rent increase %", "payments", false, "pct"),
  f("escalation_every_months", "Rent increase every (months)", "payments", false, "text"),
  f("discount_rate_pct", "Discount rate %", "rate", false, "pct"),
  f("initial_direct_costs", "Initial direct costs", "terms", false, "money"),
  f("incentives", "Incentives received", "terms", false, "money"),
  f("restoration_estimate", "Restoration estimate", "terms", false, "money"),
  f("deposit", "Deposit", "terms", false, "money"),
  f("exemption", "Exemption", "judgements", false, "enum", ["none", "short_term", "low_value"]),
  f("purchase_option_price", "Purchase option price", "judgements", false, "money"),
  f("purchase_option_certain", "Purchase option reasonably certain", "judgements", false, "bool", ["true", "false"]),
  f("notes", "Notes", "contract", false, "text"),
];
/** A document that changes a lease already in Komputy (worker AMEND_FIELDS): recorded as a lease event, never a new draft. */
export const CHANGES = ["modification", "term", "termination", "index"] as const;
export const AMEND_FIELDS: FieldDef[] = [
  f("document_kind", "New lease or a change", "amendment", false, "enum", ["new_lease", "amendment"]),
  f("amends_ref", "Contract it changes", "amendment", false, "text"),
  f("change_kind", "Type of change", "amendment", false, "enum", [...CHANGES]),
  f("effective_date", "Change takes effect", "amendment", false, "date"),
  f("new_rent", "New rent per payment", "amendment", false, "money"),
  f("new_end_date", "New end date", "amendment", false, "date"),
  f("space_reduction_pct", "Space given up %", "amendment", false, "pct"),
  f("termination_penalty", "Early exit payment", "amendment", false, "money"),
  f("change_summary", "What changed", "amendment", false, "text"),
];
export const ARRAY_KEYS = {
  payments: ["from", "to", "amount", "frequency", "kind", "index_name", "index_base"],
  options: ["kind", "exercise_from", "exercise_to", "new_end_date", "price", "reasonably_certain"],
  components: ["name", "kind", "amount", "frequency"],
} as const;

/** Built-in presets (the column maps live in the worker, sheets.PRESETS); custom ones are saved per workspace. */
export const PRESETS = [
  { id: "komputy_v2", label: "Komputy template v2", description: "Leases, Payments, Options and Components sheets from our template." },
  { id: "komputy_v1", label: "Komputy template v1", description: "The one-sheet CSV template (one payment line per lease)." },
  { id: "sap_refx", label: "SAP RE-FX", description: "Contract and condition export (RECN / condition items)." },
  { id: "oracle_lease", label: "Oracle Lease and Asset", description: "Lease details and payment schedule export." },
  { id: "visual_lease", label: "Visual Lease", description: "Lease abstract export." },
  { id: "leasequery", label: "LeaseQuery", description: "Lease list export." },
  { id: "costar", label: "CoStar Real Estate Manager", description: "Lease and rent schedule export." },
  { id: "payment_ledger", label: "Payment ledger (one row per payment)", description: "A single sheet with one row per payment: lease reference, date and amount." },
];
