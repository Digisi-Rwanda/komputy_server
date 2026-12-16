"""IFRS 18 Presentation and Disclosure in Financial Statements, as it touches a lessee's leases.

Verified against the issued text (IFRS 18, April 2024; read in AASB 18, June 2024, which carries the same paragraph
numbers): effective for annual periods beginning on or after 1 January 2027, earlier application permitted and disclosed
(C1), applied retrospectively (C2), with a reconciliation of the comparative period's profit or loss line items in the
first year (C3).

- Interest on lease liabilities: financing category. A lease liability arises from a transaction that does not involve
  only the raising of finance (59(b), B53(c)); its interest, identified applying IFRS 16, goes in financing (61(a), B54(c)),
  and stays there even for an entity whose main business is financing customers (65(b)(i)). IFRS 16.49 as amended.
- Everything else from a lease (right-of-use depreciation and impairment, short-term and low-value expense, variable payments, gains and
  losses on modifications and early ends) is in the operating category by default (52; B61 for derecognition).
- Cash flows (IAS 7 as amended by IFRS 18): principal in financing (17(e)); interest paid in financing (34A) unless the
  entity invests or finances customers as a main business and follows its profit or loss classification (34B-34D).
- Lease payments made on or before the start date are in the right-of-use asset, not the liability. IAS 7 doesn't name
  them and practice is split between investing and financing (IASB staff paper 20B, December 2025, C7): investing by
  default, as spending that results in a recognised asset (16). A fee paid to end a lease settles its liability: financing.
- Expenses by function: right-of-use depreciation is part of the depreciation total in the single note (83(a)(i)).
- Subleases: space sublet to someone else earns a return individually and largely independently of the entity's
  other resources, like an investment property (53(c), B46(b)), so its rent, finance income and the gain or loss when it
  is passed on are in the investing category by default (54, B47(a), (c), (g)). An entity whose main business is
  investing in such assets classifies them in operating (55-58): the rulebook's category can say so.

IFRS 18 doesn't apply to the IFRS for SMEs Accounting Standard.
"""

from typing import Any

EFFECTIVE = "2027-01-01"
DEFAULTS: dict[str, Any] = {
    "categories": {"depreciation": "operating", "short_term": "operating", "low_value": "operating", "gainLoss": "operating", "impairment": "operating", "variable": "operating", "interest": "financing", "fx": "financing", "sublease": "investing"},
    "cashFlows": {"principal": "financing", "interest": "financing", "exempt": "operating", "upfront": "investing", "endFee": "financing"},
}
CATEGORY = {"operating": "Operating category", "investing": "Investing category", "financing": "Financing category"}
ACTIVITY = {"operating": "operating activities", "investing": "investing activities", "financing": "financing activities"}


def adoption_start(fy_start_month: int, chosen: str | None) -> str:
    """First day of the first financial year under IFRS 18: the chosen (earlier) year, else the first year beginning on or
    after 1 January 2027 (C1)."""
    return chosen or f"2027-{int(fy_start_month or 1):02d}-01"


def status(fy_from: str, fy_start_month: int, chosen: str | None, interest_paid: str | None, params: dict[str, Any] | None) -> dict[str, Any]:
    """How IFRS 18 stands for the financial year starting `fy_from` (YYYY-MM)."""
    start = adoption_start(fy_start_month, chosen)
    first = f"{fy_from}-01"
    p = params or {}
    cats = {**DEFAULTS["categories"], **(p.get("categories") or {})}
    flows = {**DEFAULTS["cashFlows"], **(p.get("cashFlows") or {})}
    if interest_paid in ("operating", "financing"):
        flows["interest"] = interest_paid
    return {
        "from": start, "applies": first >= start, "firstYear": first == start, "early": start < EFFECTIVE,
        "categories": cats, "cashFlows": flows, "interestPaid": flows["interest"],
    }
