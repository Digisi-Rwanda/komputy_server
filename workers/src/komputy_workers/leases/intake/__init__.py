"""Lease intake (sheets, contracts, Komputy form): one field model shared by every path.

The API keeps the same list in api/src/modules/leases/intake/fields.ts (GET /leases/intake/fields); change both.
"""

from typing import Any

FREQUENCIES = ["monthly", "quarterly", "semiannual", "annual"]
ASSET_CLASSES = ["property", "vehicles", "equipment", "it", "land"]

# key, label, group, required, kind, options
FIELDS: list[tuple[str, str, str, bool, str, list[str] | None]] = [
    ("lease_ref", "Lease reference", "contract", False, "text", None),
    ("name", "Lease name", "contract", True, "text", None),
    ("entity", "Entity", "contract", False, "text", None),
    ("cost_centre", "Cost centre", "contract", False, "text", None),
    ("asset_class", "Asset class", "contract", True, "enum", ASSET_CLASSES),
    ("lessor", "Lessor", "contract", True, "text", None),
    ("location", "Location", "contract", False, "text", None),
    ("currency", "Currency", "contract", True, "text", None),
    ("commencement_date", "Commencement date", "terms", True, "date", None),
    ("end_date", "End date", "terms", True, "date", None),
    ("frequency", "Payment frequency", "payments", True, "enum", FREQUENCIES),
    ("timing", "Payment timing", "payments", True, "enum", ["advance", "arrears"]),
    ("rent_free_months", "Rent free months", "payments", False, "text", None),
    ("escalation_pct", "Rent increase %", "payments", False, "pct", None),
    ("escalation_every_months", "Rent increase every (months)", "payments", False, "text", None),
    ("discount_rate_pct", "Discount rate %", "rate", False, "pct", None),
    ("initial_direct_costs", "Initial direct costs", "terms", False, "money", None),
    ("incentives", "Incentives received", "terms", False, "money", None),
    ("restoration_estimate", "Restoration estimate", "terms", False, "money", None),
    ("deposit", "Deposit", "terms", False, "money", None),
    ("exemption", "Exemption", "judgements", False, "enum", ["none", "short_term", "low_value"]),
    ("purchase_option_price", "Purchase option price", "judgements", False, "money", None),
    ("purchase_option_certain", "Purchase option reasonably certain", "judgements", False, "bool", ["true", "false"]),
    ("notes", "Notes", "contract", False, "text", None),
]
KEYS = [f[0] for f in FIELDS]
KIND = {f[0]: f[4] for f in FIELDS}
OPTIONS = {f[0]: f[5] for f in FIELDS if f[5]}
LABEL = {f[0]: f[1] for f in FIELDS}

# The engine's lease events, as an amendment, renewal letter, rent review or exit agreement describes them.
CHANGES = ["modification", "term", "termination", "index"]
# A document that changes a lease already in Komputy: which contract, what changes and from when. Not in FIELDS: no sheet
# column or template entry, and never part of a new draft. The API keeps the same list in fields.ts (AMEND_FIELDS).
AMEND_FIELDS: list[tuple[str, str, str, bool, str, list[str] | None]] = [
    ("document_kind", "New lease or a change", "amendment", False, "enum", ["new_lease", "amendment"]),
    ("amends_ref", "Contract it changes", "amendment", False, "text", None),
    ("change_kind", "Type of change", "amendment", False, "enum", CHANGES),
    ("effective_date", "Change takes effect", "amendment", False, "date", None),
    ("new_rent", "New rent per payment", "amendment", False, "money", None),
    ("new_end_date", "New end date", "amendment", False, "date", None),
    ("space_reduction_pct", "Space given up %", "amendment", False, "pct", None),
    ("termination_penalty", "Early exit payment", "amendment", False, "money", None),
    ("change_summary", "What changed", "amendment", False, "text", None),
]
AMEND_KIND = {f[0]: f[4] for f in AMEND_FIELDS}
AMEND_OPTIONS = {f[0]: f[5] for f in AMEND_FIELDS if f[5]}
AMEND_LABEL = {f[0]: f[1] for f in AMEND_FIELDS}


def is_amendment(fields: dict) -> bool:
    return val(fields, "document_kind") == "amendment"

ARRAYS: dict[str, dict[str, tuple[str, list[str] | None]]] = {
    "payments": {
        "from": ("date", None),
        "to": ("date", None),
        "amount": ("money", None),
        "frequency": ("enum", FREQUENCIES),
        "kind": ("enum", ["fixed", "in_substance_fixed", "variable", "index_linked"]),
        "index_name": ("text", None),
        "index_base": ("text", None),
    },
    "options": {
        "kind": ("enum", ["extension", "termination", "purchase"]),
        "exercise_from": ("date", None),
        "exercise_to": ("date", None),
        "new_end_date": ("date", None),
        "price": ("money", None),
        "reasonably_certain": ("bool", ["true", "false"]),
    },
    "components": {
        "name": ("text", None),
        "kind": ("enum", ["lease", "non_lease"]),
        "amount": ("money", None),
        "frequency": ("enum", FREQUENCIES),
    },
}


def fv(value: Any, source: str, page: int | None = None, quote: str | None = None, confidence: str | None = None) -> dict:
    """One FieldValue (LEASE_INTAKE_API.md). Blank strings are stored as null (not found)."""
    v = None if value is None or str(value).strip() == "" else str(value).strip()
    out: dict[str, Any] = {"value": v, "source": source}
    if page is not None:
        out["page"] = page
    if quote:
        out["quote"] = quote
    if confidence:
        out["confidence"] = confidence
    return out


def val(d: dict, k: str) -> str:
    return ((d.get(k) or {}).get("value") or "").strip()


def empty_arrays() -> dict[str, list]:
    return {k: [] for k in ARRAYS}
