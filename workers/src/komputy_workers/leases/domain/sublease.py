"""Subleases: the lessee sublets all or part of a leased asset and becomes an intermediate lessor (IFRS 16 Appendix A).

The head lease is unchanged: its liability, interest and payments go on as before. The sublease is classified by
reference to the right-of-use asset, not the underlying asset (B58(b)):

- a finance sublease transfers the sublet share of the right-of-use asset. That share leaves the books (the engine's
  "sublease" segment derecognises it, the liability untouched) and a receivable, the net investment in the sublease,
  takes its place (67), measured at the head lease's discount rate (68). The difference is a gain or loss on the day.
  Finance income accrues at a constant rate on the net investment (75) and the sublease rent received repays it (76);
- an operating sublease leaves the right-of-use asset where it is, still depreciated, and its rent is income on a
  straight-line basis (81); the gap between the rent received and the income earned so far is accrued income.

A sublease of a short-term head lease that is expensed under the exemption is always an operating lease (B58(a)): the
head lease has no right-of-use asset to pass on, and its income sits beside the straight-line expense (exempt_books).

A sublease is stored on the head lease's terms ("subleases") by the event that starts it, with its classification
and the rate fixed then, so a later change to the head lease carries it forward unchanged. Amounts are in the lease's
own currency; fx.py translates them like the head lease's journals.

Simplifications, stated in the rulebook: the rent is a fixed amount per period, or one that rises by a fixed
percentage on each anniversary of the sublease; a finance
sublease that ends before the head lease leaves no unguaranteed residual value in the net investment (nil); and
the sublease's own initial direct costs are not added.
"""

from __future__ import annotations

from dataclasses import dataclass
from decimal import Decimal, localcontext
from typing import Any

from komputy_workers.leases.domain.dates import (
    add_days,
    days_between,
    is_iso_date,
    month_key,
    months_between,
    next_month_key,
)
from komputy_workers.leases.domain.engine import (
    BOUNDARY,
    CTX,
    ONE,
    ZERO,
    D,
    Point,
    build_cash_flows,
    month_end_at,
    pos,
    r2,
    s2,
    tau,
)

FREQUENCIES = ("monthly", "quarterly", "semiannual", "annual")
TIMINGS = ("advance", "arrears")
BEFORE = -1  # before every payment at an instant: the start of a sublease, which counts rent received that day
COLS = ("subleaseIncome", "subleaseFinanceIncome", "subleaseFinanceReceipts", "subleaseOperatingReceipts", "subleaseAdditions", "subleaseGain")


@dataclass
class Sublease:
    start: str
    end: str  # last day of the sublease
    amount: Decimal
    frequency: str
    timing: str
    share: Decimal
    classification: str  # "finance" | "operating"
    rate: Decimal
    sublessee: str
    escalation: Decimal = ZERO  # per cent a year, on each anniversary of the sublease

    @classmethod
    def of(cls, s: dict[str, Any]) -> Sublease:
        return cls(s["start"], s["endDate"], D(s["amount"]), s["frequency"], s["timing"], D(s.get("share") or "1"),
                   s["classification"], D(s.get("rate") or "0"), s.get("sublessee") or "", D(s.get("escalationPct") or "0"))


def of_terms(terms: dict[str, Any]) -> list[Sublease]:
    return [Sublease.of(s) for s in (terms.get("subleases") or [])]


def receipts(s: Sublease) -> list[Any]:
    """The rent the sublessee pays, dated like the head lease's payments, so each receipt falls in the month it is due
    (engine.pos)."""
    rule: dict[str, Any] = {"amount": str(s.amount), "frequency": s.frequency, "timing": s.timing}
    if s.escalation:
        rule["escalation"] = {"type": "fixed_pct", "everyMonths": 12, "pct": str(s.escalation / 100)}
    return build_cash_flows({"commencementDate": s.start, "endDate": s.end, "paymentRule": rule})


def errors(s: dict[str, Any], effective: str, head: dict[str, Any], others: list[dict[str, Any]]) -> dict[str, str]:
    """The sublease form's checks against the head lease's terms."""
    e: dict[str, str] = {}
    if not (s.get("sublessee") or "").strip():
        e["sublessee"] = "Who are you subletting to?"
    end = s.get("endDate") or ""
    if not is_iso_date(end):
        e["subleaseEnd"] = "Enter the date the sublease ends."
    elif end <= effective:
        e["subleaseEnd"] = "The sublease must end after it starts."
    elif end > head["endDate"]:
        e["subleaseEnd"] = (f"The sublease runs past the end of your lease ({head['endDate']}). That is a reason to reassess your "
                            "own lease term first (IFRS 16 B37(c)): record the extension, then the sublease.")
    if effective < head["commencementDate"]:
        e["effectiveDate"] = "The sublease can't start before your own lease does."
    try:
        amount, share = D(s.get("amount")), D(s.get("share") or "1")
    except ArithmeticError:
        return {**e, "subleaseAmount": "Enter the rent as a number."}
    if amount <= 0:
        e["subleaseAmount"] = "Enter the rent the sublessee pays each period."
    try:
        rise = D(s.get("escalationPct") or "0")
    except ArithmeticError:
        rise = D(-1)
    if not 0 <= rise <= 100:
        e["escalationPct"] = "Enter the yearly rise as a percentage from 0 to 100, or leave it empty."
    if s.get("frequency") not in FREQUENCIES:
        e["subleaseAmount"] = "Choose how often the sublessee pays."
    if s.get("timing") not in TIMINGS:
        e["subleaseAmount"] = "Choose whether the rent is paid in advance or in arrears."
    if not (0 < share <= 1):
        e["share"] = "The share sublet is more than 0% and at most 100% of the asset."
    elif not e.get("subleaseEnd"):
        busy = sum((D(o.get("share") or "1") for o in others if o["start"] <= end and effective <= o["endDate"]), ZERO)
        gone = sum((D(o.get("share") or "1") for o in others if o["classification"] == "finance"), ZERO)
        if busy + share > 1 or gone + share > 1:
            e["share"] = "More of the asset would be sublet than you lease. Check the share against your other subleases."
    if s.get("classification") not in (None, "", "finance", "operating"):
        e["classification"] = "A sublease is a finance or an operating lease."
    elif s.get("classification") and not (s.get("classificationReason") or "").strip():
        e["classification"] = "Say why you classify it differently from Komputy's suggestion."
    return e


def classify(start: str, end: str, rou_end: str, major_part_pct: Decimal) -> tuple[str, str]:
    """B58(b) with 63(c): the sublease against the right-of-use asset's remaining life, which ends when the head lease's
    asset is fully depreciated. Returns (classification, basis)."""
    life = months_between(start, rou_end)
    term = months_between(start, add_days(end, 1))
    pct = (term / life * 100) if life > 0 else Decimal(100)
    with localcontext() as c:
        c.prec = 6
        shown = f"{pct:.0f}"
    if pct >= major_part_pct:
        return "finance", (f"The sublease runs {shown}% of the right-of-use asset's remaining life, the major part of it "
                           f"(IFRS 16 B58(b) with 63(c); Komputy reads major part as {major_part_pct:.0f}% or more).")
    return "operating", (f"The sublease runs {shown}% of the right-of-use asset's remaining life, less than the major part "
                         f"({major_part_pct:.0f}%), so the risks and rewards of the right-of-use asset stay with you (IFRS 16 B58(b), 62).")


SHORT_TERM_BASIS = ("The head lease is short-term and expensed under the exemption, so the sublease is an operating lease "
                    "(IFRS 16 B58(a)).")


def record(s: dict[str, Any], effective: str, head: dict[str, Any], rate: str, major_part_pct: Decimal, short_term: bool = False) -> dict[str, Any]:
    """The sublease as it is stored on the head lease's terms. Under a short-term head lease it is operating (B58(a))."""
    rou_end = add_days(head.get("usefulLifeEnd") or head["endDate"], 1)
    suggested, basis = ("operating", SHORT_TERM_BASIS) if short_term else classify(effective, s["endDate"], rou_end, major_part_pct)
    chosen = suggested if short_term else s.get("classification") or suggested
    return {
        "start": effective, "endDate": s["endDate"], "sublessee": s["sublessee"].strip(), "amount": str(s["amount"]),
        "frequency": s["frequency"], "timing": s["timing"], "share": str(s.get("share") or "1"),
        "escalationPct": str(D(s.get("escalationPct") or "0")), "fixed": short_term,
        "classification": chosen, "suggested": suggested, "basis": basis,
        "override": (s.get("classificationReason") or "").strip() if chosen != suggested else "", "rate": rate,
    }


def rou_fraction(new: dict[str, Any], earlier: list[dict[str, Any]]) -> Decimal | None:
    """The fraction of the right-of-use asset still on the books that a finance sublease takes off it: its share of
    the asset over the share not already passed on by earlier finance subleases. None for an operating sublease."""
    if new["classification"] != "finance":
        return None
    kept = 1 - sum((D(o.get("share") or "1") for o in earlier if o["classification"] == "finance"), ZERO)
    return min(D(new["share"]) / kept, ONE) if kept > 0 else ONE


def exempt_books(terms: dict[str, Any]) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Operating subleases of a short-term head lease, whose books are only the straight-line expense (no schedule):
    month rows carrying just the sublease columns, and the sublease journals."""
    subs = of_terms(terms)
    if not subs:
        return [], []
    rows: list[dict[str, Any]] = []
    mk, last = month_key(min(s.start for s in subs)), max(add_days(s.end, 1) for s in subs)
    while f"{mk}-01" < last:
        nmk = next_month_key(mk)
        rows.append({"month": mk, "periodEnd": add_days(f"{nmk}-01", -1)})
        mk = nmk
    journals: list[dict[str, Any]] = []
    extend(rows, journals, terms, terms["commencementDate"], "periodic", {})
    return rows, journals


def extend(rows: list[dict[str, Any]], journals: list[dict[str, Any]], terms: dict[str, Any], comm: str, dc: str, sublet_rou: dict[str, Decimal]) -> None:
    """Add each sublease's monthly amounts to the head lease's rows and journals. `sublet_rou` is the right-of-use
    asset the engine derecognised for finance subleases, by month."""
    subs = of_terms(terms)
    if not subs or not rows:
        return
    exact: dict[str, dict[str, Decimal]] = {r["month"]: {c: ZERO for c in COLS} for r in rows}
    closing_ni: dict[str, Decimal] = {r["month"]: ZERO for r in rows}
    with localcontext(CTX):
        for s in subs:
            flows = receipts(s)
            last = add_days(s.end, 1)

            def ni_at(x: Point, flows: list[Any] = flows, s: Sublease = s) -> Decimal:
                tx = tau(comm, x[0], dc)
                return sum((f.amount * (ONE + s.rate) ** (tx - tau(comm, f.at, dc)) for f in flows if pos(f) > x), ZERO)

            total = sum((f.amount for f in flows), ZERO)
            days = Decimal(days_between(s.start, last))
            mk = month_key(s.start)
            while f"{mk}-01" < last and mk in exact:
                nmk = next_month_key(mk)
                # the net investment at the start includes rent received that day; months run month end to month end
                first = mk == month_key(s.start)
                a: Point = (s.start, BEFORE) if first else month_end_at(f"{mk}-01")
                b: Point = (last, BOUNDARY) if last <= f"{nmk}-01" else month_end_at(f"{nmk}-01")
                got = sum((f.amount for f in flows if a < pos(f) <= b), ZERO)
                e = exact[mk]
                if s.classification == "finance":
                    opening = ni_at(a)
                    if first:
                        e["subleaseAdditions"] += opening
                    e["subleaseFinanceIncome"] += ni_at(b) - opening + got
                    e["subleaseFinanceReceipts"] += got
                    closing_ni[mk] += ni_at(b)
                else:
                    e["subleaseIncome"] += total * Decimal(days_between(a[0], b[0])) / days
                    e["subleaseOperatingReceipts"] += got
                mk = nmk
    # cumulative rounding, as the engine does, so every balance ties to the cent and runs off to zero
    cum = {c: ZERO for c in COLS}
    ni = acc = ZERO
    for r in rows:
        m = r["month"]
        e, v = exact[m], {}
        for c in COLS:
            prev = cum[c]
            cum[c] = prev + e[c]
            v[c] = r2(cum[c]) - r2(prev)
        opening_ni = ni
        ni = r2(closing_ni[m]) if any(x.classification == "finance" for x in subs) else ZERO
        v["subleaseFinanceIncome"] = ni - opening_ni - v["subleaseAdditions"] + v["subleaseFinanceReceipts"]
        acc += v["subleaseIncome"] - v["subleaseOperatingReceipts"]
        gone = r2(sublet_rou.get(m, ZERO))
        v["subleaseGain"] = v["subleaseAdditions"] - gone if v["subleaseAdditions"] or gone else ZERO
        r.update({c: s2(v[c]) for c in COLS})
        r["subleaseNetInvestment"], r["subleaseAccrued"] = s2(ni), s2(acc)
        base = {"month": m, "date": r["periodEnd"]}
        if v["subleaseAdditions"]:
            journals += [
                {**base, "kind": "sublease_initial", "memo": "Finance sublease: net investment", "account": "sublease_receivable", "debit": s2(v["subleaseAdditions"]), "credit": "0.00"},
                {**base, "kind": "sublease_initial", "memo": "Finance sublease: net investment", "account": "sublease_gain_loss", "debit": "0.00", "credit": s2(v["subleaseAdditions"])},
            ]
        lines = [
            ("sublease_income", "Finance sublease: finance income", "sublease_receivable", "sublease_finance_income", v["subleaseFinanceIncome"]),
            ("sublease_receipt", "Finance sublease: rent received", "sublease_cash", "sublease_receivable", v["subleaseFinanceReceipts"]),
            ("sublease_receipt", "Operating sublease: rent received", "sublease_cash", "sublease_income", v["subleaseOperatingReceipts"]),
            ("sublease_income", "Operating sublease: straight-line income", "sublease_accrued", "sublease_income", v["subleaseIncome"] - v["subleaseOperatingReceipts"]),
        ]
        for kind, memo, dr, cr, amt in lines:
            if amt:
                d, c = (dr, cr) if amt > 0 else (cr, dr)
                journals += [{**base, "kind": kind, "memo": memo, "account": d, "debit": s2(abs(amt)), "credit": "0.00"},
                             {**base, "kind": kind, "memo": memo, "account": c, "debit": "0.00", "credit": s2(abs(amt))}]
