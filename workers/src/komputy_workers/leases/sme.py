"""IFRS for SMEs Section 20 (lessee): finance or operating classification, and how each is booked.

Section 20 was not aligned with IFRS 16 in the 2025 third edition, so an SME still classifies each lease (20.4-20.7).
Finance leases are capitalised at the lower of fair value and the present value of the minimum lease payments (20.9),
with contingent rents such as index increases expensed when incurred (20.11). Operating leases are expensed straight-line,
or as the payments fall due when they are structured to rise with expected general inflation (20.15(b)).
"""

from collections import defaultdict
from decimal import Decimal, localcontext
from typing import Any

from komputy_workers.leases.domain.dates import add_days, days_between, month_end
from komputy_workers.leases.domain.engine import CTX, D, _pair, build_cash_flows, exempt_expense, pv_at, r2

SMES = "SMES"
GUIDE = {"majorPartPct": 75, "substantiallyAllPct": 90}


def term_years(t: dict[str, Any]) -> Decimal:
    return Decimal(days_between(t["commencementDate"], add_days(t["endDate"], 1))) / Decimal("365.25")


def suggest(first: Any, pv: Decimal | None, facts: dict[str, Any], guide: dict[str, Any] | None = None) -> tuple[str, list[str]]:
    """(finance | operating, reasons) from the 20.5 situations, using what is recorded. `first` is the initial version."""
    g = {**GUIDE, **(guide or {})}
    a, t = first.assessment or {}, first.terms or {}
    if (a.get("exemption") or "none") not in ("none", None):
        return "operating", ["Recorded as a short-term or low-value lease, so it doesn't transfer the risks and rewards of ownership."]
    why: list[str] = []
    if facts.get("transfersOwnership"):
        why.append("Ownership passes to you at the end of the lease (20.5(a)).")
    po = a.get("purchaseOption") or {}
    if po.get("exists") and po.get("reasonablyCertain"):
        why.append("You are reasonably certain to use the purchase option (20.5(b)).")
    life = D(facts.get("economicLifeYears")) if facts.get("economicLifeYears") not in (None, "") else None
    if life and life > 0:
        yrs = term_years(t)
        if yrs * 100 >= life * D(g["majorPartPct"]):
            why.append(f"The {yrs:.1f}-year term is the major part of the asset's {life.normalize():f}-year economic life (20.5(c)).")
    fv = D(facts.get("fairValue")) if facts.get("fairValue") not in (None, "") else None
    if fv and fv > 0 and pv is not None and pv * 100 >= fv * D(g["substantiallyAllPct"]):
        why.append(f"The present value of the payments ({pv:,.0f}) is substantially all of the asset's fair value ({fv:,.0f}) (20.5(d)).")
    if facts.get("specialised"):
        why.append("The asset is so specialised that only you can use it without major changes (20.5(e)).")
    if why:
        return "finance", why
    missing = [k for k, v in (("economic life", life), ("fair value", fv)) if not v]
    return "operating", [
        "None of the 20.5 situations applies to what is recorded, so the lease doesn't transfer substantially all the risks and rewards of ownership."
        + (f" Add the asset's {' and '.join(missing)} to test 20.5(c) and (d)." if missing else "")
    ]


def classify(first: Any, pv: Decimal | None, row: Any, guide: dict[str, Any] | None = None) -> dict[str, Any]:
    """The class the books use: the reviewer's decision when there is one, else the suggestion."""
    facts = dict((row.facts or {}) if row is not None else {})
    cls, reasons = suggest(first, pv, facts, guide)
    decided = row is not None and row.decision in ("finance", "operating")
    return {
        "class": row.decision if decided else cls, "suggested": cls, "decided": decided, "reasons": reasons,
        "inflationLinked": bool(facts.get("inflationLinked")), "facts": facts,
    }


def operating_journals(terms: dict[str, Any], as_paid: bool) -> list[dict[str, Any]]:
    """20.15: straight-line over the term, or (b) the payment due each month when rent follows general inflation."""
    if not as_paid:
        return exempt_expense(terms)
    by_month: dict[str, Decimal] = defaultdict(lambda: D(0))
    for f in build_cash_flows(terms):
        by_month[f.date[:7]] += f.amount
    out: list[dict[str, Any]] = []
    for mk in sorted(by_month):
        base = {"month": mk, "date": month_end(mk), "kind": "expense", "memo": "Operating lease payment (IFRS for SMEs 20.15(b))"}
        _pair(out, base, "lease_expense", "cash_payable", r2(by_month[mk]))
    return out


def fair_value_rate(terms: dict[str, Any], rate: Decimal, fair_value: Decimal, dc: str) -> Decimal | None:
    """20.9: when the fair value is below the present value of the minimum lease payments, the rate at which they
    discount to the fair value (so the liability starts at fair value). None when no cap applies."""
    comm = terms["commencementDate"]
    flows = build_cash_flows(terms)
    prepaid = sum((f.amount for f in flows if f.at <= comm), D(0)) + D(terms.get("prepaidBeforeCommencement"))

    def pv(r: Decimal) -> Decimal:
        return pv_at(flows, comm, r, comm, dc) + prepaid

    if fair_value <= prepaid or pv(rate) <= fair_value:
        return None
    lo, hi = rate, Decimal("1")
    while pv(hi) > fair_value and hi < 64:
        lo, hi = hi, hi * 2
    with localcontext(CTX):
        for _ in range(80):
            mid = (lo + hi) / 2
            lo, hi = (mid, hi) if pv(mid) > fair_value else (lo, mid)
    return ((lo + hi) / 2).quantize(Decimal("0.0000001"))


def contingent_rent(base_rows: list[dict[str, Any]], full_rows: list[dict[str, Any]]) -> dict[str, Decimal]:
    """20.11: payments above (or below) those in the liability, by month: index increases, expensed as incurred."""
    base = {r["month"]: D(r.get("payments")) for r in base_rows}
    out: dict[str, Decimal] = {}
    for r in full_rows:
        diff = D(r.get("payments")) - base.get(r["month"], D(0))
        if diff:
            out[r["month"]] = r2(diff)
    return out


def contingent_journals(rent: dict[str, Decimal]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for mk in sorted(rent):
        _pair(out, {"month": mk, "date": month_end(mk), "kind": "expense", "memo": "Contingent rent (IFRS for SMEs 20.11)"}, "lease_expense", "cash_payable", rent[mk])
    return out


# ─── Data and booking ──────────────────────────────────────────────────────


async def framework_of(conn: Any, tenant_id: str) -> str:
    from sqlalchemy import select

    from komputy_workers.runtime.db import table

    et = table("lease_entities")
    return (await conn.execute(select(et.c.framework).where(et.c.tenant_id == tenant_id))).scalar() or "IFRS16"


async def decision_of(conn: Any, tenant_id: str, lease_id: str) -> Any:
    from sqlalchemy import select, text

    from komputy_workers.runtime.db import metadata

    if "lease_classifications" not in metadata.tables:
        if (await conn.execute(text("select to_regclass('public.lease_classifications')"))).scalar() is None:
            return None
        await conn.run_sync(lambda c: metadata.reflect(c, only=["lease_classifications"], extend_existing=True))
    t = metadata.tables["lease_classifications"]
    return (await conn.execute(select(t).where(t.c.tenant_id == tenant_id, t.c.lease_id == lease_id))).first()


def base_chain(chain: list[Any]) -> list[Any]:
    """The chain the liability follows under Section 20: index (CPI) changes are contingent rent, not remeasurements."""
    return [v for i, v in enumerate(chain) if i == 0 or v.event != "index"]


async def sme_books(conn: Any, chain: list[Any], row: Any, dc: str) -> dict[str, Any]:
    """Treatment, classification, rows and journals of a lease under IFRS for SMEs."""
    from komputy_workers.leases.common import segment_inputs
    from komputy_workers.leases.domain.engine import compute
    from komputy_workers.leases.rules import params

    first = chain[0]
    base = segment_inputs(base_chain(chain))
    c0 = compute(base[:1], dc)
    seg0 = c0.segments[0]
    guide = await params(conn, "sme_lease_classification", first.terms["commencementDate"])
    cl = classify(first, seg0.L0 + seg0.prepaid, row, guide)
    if cl["class"] == "operating":
        as_paid = cl["inflationLinked"]
        return {"treatment": "operating_as_paid" if as_paid else "operating", "classification": cl, "rows": [],
                "journals": operating_journals(chain[-1].terms, as_paid), "segments": [], "ok": True}
    fv = D(cl["facts"].get("fairValue")) if cl["facts"].get("fairValue") not in (None, "") else None
    capped = fair_value_rate(first.terms, D(base[0]["rate"]), fv, dc) if fv and fv > 0 else None
    if capped is not None:
        cl["fairValueRate"] = str(capped)
        cl["reasons"] = [*cl["reasons"], f"The fair value is below the present value of the payments, so the lease is recorded at fair value: the implied rate is {capped * 100:.4f}% (20.9)."]
        base[0] = {**base[0], "rate": str(capped)}
    c = compute(base, dc)
    rows, journals = [dict(r) for r in c.rows], list(c.journals)
    if len(base) < len(chain):
        full = segment_inputs(chain)
        full[0] = base[0]
        rent = contingent_rent(c.rows, compute(full, dc).rows)
        for r in rows:
            if r["month"] in rent:
                r["contingentRent"] = str(rent[r["month"]])
        journals += contingent_journals(rent)
    return {"treatment": "capitalised", "classification": cl, "rows": rows, "journals": journals, "segments": [s.to_json() for s in c.segments], "ok": c.ok}


async def books_table(conn: Any) -> Any:
    """lease_books, re-reflected if this worker started before migration 0013 added treatment/classification."""
    from komputy_workers.runtime.db import metadata

    t = metadata.tables["lease_books"]
    if "treatment" not in t.c:
        await conn.run_sync(lambda c: metadata.reflect(c, only=["lease_books"], extend_existing=True))
        t = metadata.tables["lease_books"]
    return t


async def treatment_of(conn: Any, lease_id: str) -> str | None:
    from sqlalchemy import select

    t = await books_table(conn)
    return (await conn.execute(select(t.c.treatment).where(t.c.lease_id == lease_id))).scalar() if "treatment" in t.c else None
