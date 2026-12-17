"""IFRS for SMEs Section 20 (lessee): finance or operating classification, and how each is booked.

Section 20 was not aligned with IFRS 16 in the 2025 third edition, so an SME still classifies each lease (20.4-20.7).
Finance leases are capitalised at the lower of fair value and the present value of the minimum lease payments (20.9),
with contingent rents such as index increases expensed when incurred (20.11). Operating leases are expensed straight-line,
or as the payments fall due when they are structured to rise with expected general inflation (20.15(b)).

A change to an operating lease counts from its date: the revised agreement is a new agreement over its term (20.8 and the
IFRS Foundation's Module 20), so what is already expensed stays and the rest is spread over the term that is left. Section
20 has no 12-month limit, so the IFRS 16 test on short-term leases doesn't apply. The class is looked at again then (20.8):
when a reviewer says it is a finance lease from that date, the lease stops being an operating lease that day and goes onto
the balance sheet with the payments still to be made. A finance lease can become an operating lease in the same way: the
asset and what is owed come off the balance sheet that day, the difference is a gain or loss (11.36-11.38, 17.27-17.30),
and the payments still to be made are expensed over the term that is left. Komputy suggests the class, and the books
follow only the reviewer.

Space sublet to someone else is classified against the asset itself (20.4-20.5). Sublet from an operating lease, it is
always an operating lease: the SME has no risks and rewards of the asset to pass on. Its own lease doesn't change, and
the rent is income on a straight-line basis (20.25). Sublet from a finance lease, it is a finance lease when it runs for
the major part of the asset's economic life (20.5(c)) or its rent is worth substantially all of the fair value of what
is sublet (20.5(d)); otherwise an operating lease. A finance sublease takes its share of the asset off the books, and a
receivable at the net investment in the sublease takes its place (20.17), the difference being a gain or loss that day.
The net investment is measured at the rate implicit in the sublease, worked out from the fair value of what is sublet
on that day, with no unguaranteed residual value and no initial direct costs; finance income accrues at that constant
rate (20.19). A finance sublease that ends early gives the asset back at the net investment then, as under IFRS 16.
The lease can't change class while a finance sublease of it is running.
"""

from collections import defaultdict
from datetime import date
from decimal import Decimal, localcontext
from types import SimpleNamespace
from typing import Any

from komputy_workers.leases.domain.dates import add_days, days_between, month_end, month_key, next_month_key
from komputy_workers.leases.domain.engine import (
    CTX,
    SUBLEASE_EVENTS,
    D,
    Flow,
    _pair,
    build_cash_flows,
    exempt_chain_expense,
    pv_at,
    r2,
    s2,
)
from komputy_workers.leases.domain.slb import carrying as slb_carrying

SMES = "SMES"
GUIDE = {"majorPartPct": 75, "substantiallyAllPct": 90}


def term_years(t: dict[str, Any]) -> Decimal:
    return Decimal(days_between(t["commencementDate"], add_days(t["endDate"], 1))) / Decimal("365.25")


def suggest(first: Any, pv: Decimal | None, facts: dict[str, Any], guide: dict[str, Any] | None = None, on: str = "") -> tuple[str, list[str]]:
    """(finance | operating, reasons) from the 20.5 situations, using what is recorded. `first` is the initial version,
    or, with `on`, the revised agreement from that date."""
    if on:
        day = date.fromisoformat(on)
        on = f"{day.day} {day:%b %Y}"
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
            why.append(f"The {yrs:.1f} years left from {on} are the major part of the {life.normalize():f} years the asset can still be used (20.5(c))." if on
                       else f"The {yrs:.1f}-year term is the major part of the asset's {life.normalize():f}-year economic life (20.5(c)).")
    fv = D(facts.get("fairValue")) if facts.get("fairValue") not in (None, "") else None
    if fv and fv > 0 and pv is not None and pv * 100 >= fv * D(g["substantiallyAllPct"]):
        why.append(f"The present value of the payments ({pv:,.0f}) is substantially all of the asset's fair value ({fv:,.0f}) (20.5(d)).")
    if facts.get("specialised"):
        why.append("The asset is so specialised that only you can use it without major changes (20.5(e)).")
    if why:
        return "finance", why
    missing = [k for k, v in (("economic life", life), (f"fair value on {on}" if on else "fair value", fv)) if not v]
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


AGREED = ("modification", "term")  # what lessee and lessor agree to change; an index rise or a sublease isn't


def change_index(chain: list[Any], row: Any) -> int | None:
    """Where an operating lease became a finance lease, in its approved versions: the agreed change a reviewer named (20.8)."""
    n = (row.facts or {}).get("changeFrom") if row is not None and row.decision == "operating" else None
    if n is None or financing(chain[0].terms):
        return None
    return next((i for i, v in enumerate(chain) if i and v.n == int(n) and v.event in AGREED), None)


def released_index(chain: list[Any], row: Any) -> int | None:
    """Where a finance lease became an operating lease (20.8): as change_index, the other way round."""
    if row is None or row.decision != "finance":
        return None
    return change_index(chain, SimpleNamespace(decision="operating", facts=row.facts))


def released_inputs(chain: list[Any], k: int, facts: dict[str, Any], dc: str, cl: dict[str, Any] | None = None,
                    index_too: bool = False) -> list[dict[str, Any]]:
    """Engine inputs of the finance lease until its version k, where it ends: the asset and what is owed come off."""
    past = chain[:k]
    head = head_inputs([v for i, v in enumerate(past) if i == 0 or v.event != "index"] if not index_too else past)
    head = capped_base(cl if cl is not None else {"facts": facts, "reasons": []}, chain[0], head, None, dc)
    return [*head, {**head[-1], "start": chain[k].effective_date.isoformat(), "event": "termination", "scopeDecrease": None, "terminationPenalty": None}]


def operating_inputs(chain: list[Any], row: Any) -> list[dict[str, Any]]:
    """Engine inputs of an operating lease's expense: the whole lease, or the new agreement from the change that made a
    finance lease an operating one, with the payments due from that day."""
    from komputy_workers.leases.common import segment_inputs

    k = released_index(chain, row)
    if k is None:
        return head_inputs(chain)
    out = plain(segment_inputs([chain[0], *[v for v in chain[k:] if v.event not in SUBLEASE_EVENTS]])[1:])
    return [{**out[0], "event": "initial", "since": out[0]["start"], "scopeDecrease": None, "asPaid": bool((row.facts or {}).get("inflationLinked"))}, *out[1:]]


def flows_from(v: Any) -> tuple[str, list[Flow]]:
    """The date of a change, and the payments still to be made from then."""
    on = v.effective_date.isoformat()
    return on, [f for f in build_cash_flows(v.terms) if f.date >= on]


def retest(chain: list[Any], facts: dict[str, Any], guide: dict[str, Any], dc: str) -> list[dict[str, Any]]:
    """20.8: the class of the revised agreement, for each change the two sides agreed to: what is left of the term and the
    rent against what is left of the asset's life and its fair value on that day."""
    out = []
    life = D(facts.get("economicLifeYears")) if facts.get("economicLifeYears") not in (None, "") else None
    for v in chain[1:]:
        if v.event not in AGREED:
            continue
        on, flows = flows_from(v)
        used = Decimal(days_between(chain[0].terms["commencementDate"], on)) / Decimal("365.25")
        left = max(life - used, Decimal("0.1")).quantize(Decimal("0.1")) if life else None
        rate = D((facts.get("changeRate") if v.n == facts.get("changeFrom") else None) or (v.rate or {}).get("value") or "0")
        pv = pv_at(flows, on, rate, on, dc) + sum((f.amount for f in flows if f.at <= on), D(0))
        as_new = SimpleNamespace(terms={**v.terms, "commencementDate": on}, assessment={**(v.assessment or {}), "exemption": "none"})
        cls, why = suggest(as_new, pv, {**facts, "economicLifeYears": left, "fairValue": facts.get("changeFairValue")}, guide, on)
        out.append({"n": v.n, "from": on, "event": v.event, "suggested": cls, "reasons": why})
    return out


def operating_journals(segs: list[dict[str, Any]], as_paid: bool) -> list[dict[str, Any]]:
    """20.15: straight-line over the term, or (b) the payment due each month when rent follows general inflation.
    `segs` are the lease and its changes (engine inputs): each change counts from its date, and an early end stops it."""
    return exempt_chain_expense([{**s, "asPaid": as_paid} for s in segs])


def fair_value_rate(terms: dict[str, Any], rate: Decimal, fair_value: Decimal, dc: str, on: str = "") -> Decimal | None:
    """20.9: when the fair value is below the present value of the minimum lease payments, the rate at which they
    discount to the fair value (so the liability starts at fair value). None when no cap applies. `on`: the date of the
    change from which the lease is a finance lease, instead of its start."""
    comm = on or terms["commencementDate"]
    flows = [f for f in build_cash_flows(terms) if not on or f.date >= on]
    prepaid = sum((f.amount for f in flows if f.at <= comm), D(0)) + (D(0) if on else D(terms.get("prepaidBeforeCommencement")))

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


CONTINGENT = "Contingent rent (IFRS for SMEs 20.11)"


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
        _pair(out, {"month": mk, "date": month_end(mk), "kind": "expense", "memo": CONTINGENT}, "lease_expense", "cash_payable", rent[mk])
    return out


# ─── Sale and leaseback (20.32-20.35) ──────────────────────────────────────
#
# Section 20 keeps the older model: the sale is always recognised, and what happens to the profit depends on the
# leaseback's class (20.32). A finance leaseback defers any excess of proceeds over carrying amount and releases it
# over the lease term (20.33). An operating leaseback recognises the profit or loss at once when the price is fair
# value; a price above fair value defers the excess over fair value, released over the period the asset is used
# (the lease term, for the seller-lessee); a price below fair value is recognised at once unless below-market rent
# makes up for a loss, which is then deferred and released in proportion to the rent (20.34). Section 20 says nothing
# of a loss on a finance leaseback or of a fair value below carrying amount: both are recognised at once, the asset
# being worth less than it was carried at.


def slb_facts(terms: dict[str, Any]) -> dict[str, Any] | None:
    s = terms.get("saleLeaseback")
    return s if isinstance(s, dict) and s.get("isSale") is not None else None


def financing(terms: dict[str, Any]) -> bool:
    """A sale and leaseback with a price to buy the asset back: the seller keeps control (23.51), so nothing is sold and
    nothing is leased. The asset stays in the books and the proceeds are a loan the rent and the repurchase price repay
    (Section 11), booked as IFRS 16.103 books a transfer that isn't a sale."""
    s = slb_facts(terms)
    return bool(s) and not s["isSale"]


def financing_class(chain: list[Any], c: Any) -> dict[str, Any]:
    """The classification stored for such a loan: no lease to classify, and what the note says about it."""
    s = slb_facts(chain[0].terms) or {}
    sl = c.segments[0].slb if c.segments else None
    return {"class": "financing", "suggested": "financing", "decided": True, "facts": {}, "inflationLinked": False,
            "reasons": ["The company can buy the asset back, so it keeps control of it and nothing is sold (IFRS for SMEs 23.51): "
                        "the asset stays in the books and the proceeds are a loan repaid by the rent and the repurchase price."],
            "saleLeaseback": {"leaseback": "financing", "proceeds": s2(D(s.get("proceeds"))), "fairValue": s2(D(s.get("fairValue"))),
                              "carryingAmount": s2(D(s.get("carryingAmount"))), "repurchasePrice": s2(D(s.get("repurchasePrice"))),
                              "effectiveRate": str(sl.rate) if sl is not None else None,
                              "recognised": "0.00", "deferredGain": "0.00", "deferredLoss": "0.00"}}


def without_slb(inputs: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Engine inputs without the IFRS 16 sale and leaseback (Section 20 measures the leaseback as any other lease)."""
    return [{**x, "terms": {k: v for k, v in x["terms"].items() if k != "saleLeaseback"}} if "saleLeaseback" in x["terms"] else x for x in inputs]


def head_inputs(chain: list[Any]) -> list[dict[str, Any]]:
    """Engine inputs of the SME's own lease: without the IFRS 16 sale and leaseback, and without subleases, which leave
    it as it was."""
    from komputy_workers.leases.common import segment_inputs

    return plain(segment_inputs([v for v in chain if v.event not in SUBLEASE_EVENTS]))


def with_change(chain: list[Any], v: Any, row: Any = None, dc: str = "periodic") -> list[dict[str, Any]]:
    """Engine inputs to measure one change to a finance lease: earlier index changes never reached its liability."""
    from komputy_workers.leases.common import segment_inputs

    return [*own_inputs(chain, row, dc), *plain(segment_inputs([chain[-1], v]))[1:]]


def own_inputs(chain: list[Any], row: Any = None, dc: str = "periodic") -> list[dict[str, Any]]:
    """Engine inputs of a finance lease as its books have it: at the fair value's rate when that caps it (20.9), or from
    the change that made it a finance lease (20.8), with any part of it sublet under a finance lease."""
    k = change_index(chain, row)
    if k is not None:
        return sublet_inputs(changed_inputs(chain, k, row.facts, dc), chain)[0]
    facts = dict((row.facts or {}) if row is not None else {})
    return sublet_inputs(capped_base({"facts": facts, "reasons": []}, chain[0], head_inputs(base_chain(chain)), slb_facts(chain[0].terms), dc), chain)[0]


def changed_inputs(chain: list[Any], k: int, facts: dict[str, Any], dc: str, index_too: bool = False) -> list[dict[str, Any]]:
    """Engine inputs of a lease that was an operating lease until its version k and a finance lease from then on: index
    changes count in the rent expensed before that, and are contingent rent after it (20.11) unless `index_too`."""
    keep = [v for i, v in enumerate(chain) if i == k or (v.event not in SUBLEASE_EVENTS and (i < k or index_too or v.event != "index"))]
    out = []
    for x, v in zip(head_inputs(keep), keep, strict=True):
        x = {**x, "capitalised": v is chain[k]}
        if v is chain[k]:
            x["rate"] = str(change_rate(v, facts, dc)[0])
        elif v.n < chain[k].n and facts.get("inflationLinked"):
            x["asPaid"] = True
        out.append(x)
    return out


def change_rate(v: Any, facts: dict[str, Any], dc: str) -> tuple[Decimal, bool]:
    """The rate of a lease that becomes a finance lease at change v, and whether the fair value set it (20.9)."""
    rate = D(facts.get("changeRate") or (v.rate or {}).get("value") or "0")
    fv = D(facts.get("changeFairValue")) if facts.get("changeFairValue") not in (None, "") else D(0)
    capped = fair_value_rate(v.terms, rate, fv, dc, v.effective_date.isoformat()) if fv > 0 else None
    return (rate, False) if capped is None else (capped, True)


def plain(inputs: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Engine inputs as Section 20 sees them: without the IFRS 16 sale and leaseback, and without subleases."""
    return [{**x, "terms": {k: v for k, v in x["terms"].items() if k != "subleases"}} if x["terms"].get("subleases") else x for x in without_slb(inputs)]


def sme_finance(s: dict[str, Any]) -> bool:
    """A finance sublease recorded under Section 20. One entered while the company was on IFRS 16 counts as operating."""
    return s.get("framework") == SMES and s.get("classification") == "finance"


def let_out(terms: dict[str, Any], finance: bool = False) -> dict[str, Any]:
    """The terms with every sublease as an operating one, except, with `finance`, a finance sublease recorded under
    Section 20 (from a lease on the balance sheet)."""
    return {**terms, "subleases": [{**s, "classification": "finance" if finance and sme_finance(s) else "operating"} for s in terms.get("subleases") or []]}


def event_sublease(v: Any) -> dict[str, Any] | None:
    """The sublease a sublease event starts or ends."""
    subs = v.terms.get("subleases") or []
    if v.event == "sublease":
        return subs[-1] if subs else None
    if v.event == "sublease_end":
        on = v.effective_date.isoformat()
        return next((s for s in subs if s.get("ended") == on), None)
    return None


def sublet_inputs(inputs: list[dict[str, Any]], chain: list[Any]) -> tuple[list[dict[str, Any]], bool]:
    """Engine inputs of a finance lease with what it sublets, when part of it is sublet under a finance lease: that
    sublease's start and early end are segments that take its share of the asset off and give it back, and every
    sublease's rent is in the rows (sublease.extend). The inputs as given, and False, when nothing is sublet that way."""
    subs = let_out(chain[-1].terms, finance=True)["subleases"]
    if not any(s["classification"] == "finance" for s in subs):
        return inputs, False
    out = [{**x, "terms": {**x["terms"], "subleases": subs}} for x in inputs]
    for v in chain:
        rec = event_sublease(v) if v.event in SUBLEASE_EVENTS else None
        if rec is None or not sme_finance(rec):
            continue
        on = v.effective_date.isoformat()
        at = max(i for i, x in enumerate(out) if x["start"] <= on)
        out.insert(at + 1, {"start": on, "terms": out[at]["terms"], "rate": out[at]["rate"], "event": v.event, "terminationPenalty": None,
                            "scopeDecrease": str(v.scope_decrease) if v.event == "sublease" and v.scope_decrease is not None else None})
    end = chain[-1].terms["endDate"]
    for s in subs:  # a residual value comes back the day after the sublease ends, like an early end (20.17(b))
        on = add_days(s["endDate"], 1)
        if sme_finance(s) and not s.get("ended") and D(s.get("residualValue") or "0") and on <= end:
            at = max(i for i, x in enumerate(out) if x["start"] <= on)
            out.insert(at + 1, {"start": on, "terms": out[at]["terms"], "rate": out[at]["rate"], "event": "sublease_end", "terminationPenalty": None,
                                "scopeDecrease": None})
    return out, True


OPERATING_BASIS = ("Your own lease is an operating lease, so the risks and rewards of owning the asset aren't yours to pass on: the sublease "
                   "is an operating lease too (IFRS for SMEs 20.4).")


def sublease_class(s: dict[str, Any], start: str, head: dict[str, Any], rate: Any, operating: bool, facts: dict[str, Any],
                   guide: dict[str, Any] | None = None, implicit: Any = None) -> tuple[str, str, str]:
    """(class Komputy suggests, why, error) for a sublease, tested against the asset itself (20.5(c), (d)). `implicit`:
    the rate implicit in it, when the fair value of what is sublet is given. The error is empty unless the facts are
    missing; then the other two are."""
    from komputy_workers.leases.domain import sublease

    if operating:
        return "operating", OPERATING_BASIS, ""
    g = {**GUIDE, **(guide or {})}
    life = D(facts.get("economicLifeYears")) if facts.get("economicLifeYears") not in (None, "") else D(0)
    if life <= 0:
        return "", "", ("Add the asset's economic life first, under Finance or operating lease on the lease's Summary. Komputy needs it to tell whether the "
                        "sublease is a finance or an operating lease (IFRS for SMEs 20.5(c)).")
    years = term_years({"commencementDate": start, "endDate": s["endDate"]})
    if years * 100 >= life * D(g["majorPartPct"]):
        return "finance", (f"The sublease runs {years:.1f} years, the major part of the asset's {life.normalize():f}-year economic life, so the risks and rewards "
                           "of what you sublet pass to them: it is a finance lease (IFRS for SMEs 20.5(c))."), ""
    # 20.5(d): the minimum lease payments alone, without the residual value, at the rate implicit in the sublease when
    # its fair value is given (`implicit`), else at your own lease's rate against a share of the asset's fair value
    one = sublease.Sublease.of({**s, "residualValue": "0", "start": start, "classification": "finance", "rate": str(implicit if implicit is not None else rate or "0")})
    own = implicit is not None
    fv = D(s["fairValue"]) if own else (D(facts.get("fairValue")) * one.share if facts.get("fairValue") not in (None, "") else D(0))
    where = ("even before discounting" if not D(implicit) else "at the rate implicit in the sublease") if own else "at your lease's rate"
    if fv > 0:
        with localcontext(CTX):
            pv = sublease.net_investment(one, sublease.receipts(one), (start, sublease.BEFORE), head["commencementDate"], "periodic")
        if pv * 100 >= fv * D(g["substantiallyAllPct"]):
            return "finance", (f"The rent they pay is worth {pv:,.0f} today {where}, substantially all of the fair value of what you sublet ({fv:,.0f}), "
                               "so it is a finance lease (IFRS for SMEs 20.5(d))."), ""
        return "operating", (f"The sublease runs {years:.1f} years of the asset's {life.normalize():f}-year economic life, and the rent they pay is worth {pv:,.0f} "
                             f"today {where}, short of the fair value of what you sublet ({fv:,.0f}): you keep the risks and rewards of the asset, "
                             "so it is an operating lease (IFRS for SMEs 20.4-20.5)."), ""
    return "operating", (f"The sublease runs {years:.1f} years of the asset's {life.normalize():f}-year economic life, so you keep the risks and rewards of the asset: "
                         "it is an operating lease (IFRS for SMEs 20.4-20.5)."), ""


def slb_measure(s: dict[str, Any], cls: str) -> dict[str, Any]:
    """Profit now, and what is deferred, for a finance or operating leaseback (20.33, 20.34)."""
    p, fv = D(s.get("proceeds")), D(s.get("fairValue"))
    ca, ca_fn, ca_rate = slb_carrying(s)
    zero = D(0)
    if cls == "finance":
        gain_def, loss_def = max(p - ca, zero), zero
    else:
        gain_def = max(p - fv, zero)
        loss_def = max(zero, min(ca, fv) - p) if p < fv and s.get("rentBelowMarket") else zero
    now = p - ca - gain_def + loss_def
    return {"leaseback": cls, "proceeds": s2(p), "fairValue": s2(fv), "carryingAmount": s2(ca),
            "recognised": s2(now), "deferredGain": s2(gain_def), "deferredLoss": s2(loss_def), "rentBelowMarket": bool(s.get("rentBelowMarket")),
            **({"carryingFunctional": s2(ca_fn), "carryingRate": str(ca_rate)} if ca_fn is not None else {})}


def _term_months(terms: dict[str, Any], first: str = "", last: str = "") -> list[str]:
    out, m, last = [], first or month_key(terms["commencementDate"]), last or month_key(terms["endDate"])
    while m <= last:
        out.append(m)
        m = next_month_key(m)
    return out


def _spread(total: Decimal, weights: list[Decimal]) -> list[Decimal]:
    """total over the weights, cumulative rounding so the parts add to the cent."""
    w = sum(weights, D(0))
    if not total or not w:
        return [D(0)] * len(weights)
    out, cum, done = [], D(0), D(0)
    for x in weights:
        cum += x
        part = r2(total * cum / w) - done
        out.append(part)
        done += part
    return out


def _rent_weights(terms: dict[str, Any], months: list[str]) -> list[Decimal]:
    rent: dict[str, Decimal] = defaultdict(lambda: D(0))
    for f in build_cash_flows(terms):
        rent[f.date[:7]] += f.amount
    weights = [rent[mk] for mk in months]
    return weights if any(weights) else [D(1)] * len(months)


def term_changes(chain: list[Any]) -> list[tuple[str, str, dict[str, Any]]]:
    """(month of the change, last month of the term from then, the terms then) for each agreed change that moves the end
    of the lease; a termination ends it that month."""
    out, end = [], month_key(chain[0].terms["endDate"])
    for v in chain[1:]:
        if v.event not in (*AGREED, "termination"):
            continue
        on = month_key(v.effective_date.isoformat())
        last = on if v.event == "termination" else month_key(v.terms["endDate"])
        if last != end:
            out.append((on, max(last, on), v.terms))
            end = last
    return out


def slb_releases(m: dict[str, Any], terms: dict[str, Any], changes: list[tuple[str, str, dict[str, Any]]] = ()) -> dict[str, tuple[Decimal, Decimal]]:
    """Month -> (deferred gain released, deferred loss released). The gain goes straight-line over the lease term; the
    loss in proportion to the rent (20.34). When an agreed change moves the end of the lease, what is still deferred goes
    over the term as it now stands, from the month of the change; when the lease ends early, all of it that month."""
    months = _term_months(terms)
    g = dict(zip(months, _spread(D(m["deferredGain"]), [D(1)] * len(months)), strict=True))
    lo = dict(zip(months, _spread(D(m["deferredLoss"]), _rent_weights(terms, months)), strict=True))
    for on, last, t in changes:
        left_g = sum((x for k, x in g.items() if k >= on), D(0))
        left_lo = sum((x for k, x in lo.items() if k >= on), D(0))
        g, lo = {k: x for k, x in g.items() if k < on}, {k: x for k, x in lo.items() if k < on}
        tail = _term_months(t, on, last)
        g |= dict(zip(tail, _spread(left_g, [D(1)] * len(tail)), strict=True))
        lo |= dict(zip(tail, _spread(left_lo, _rent_weights(t, tail)), strict=True))
    return {mk: (g.get(mk, D(0)), lo.get(mk, D(0))) for mk in sorted(set(g) | set(lo))}


def slb_journals(m: dict[str, Any], terms: dict[str, Any], changes: list[tuple[str, str, dict[str, Any]]] = ()) -> tuple[list[dict[str, Any]], dict[str, Decimal]]:
    """The sale (the profit recognised now is the balancing line) and each month's release. Also month -> profit or
    loss from the sale and leaseback (a gain is positive)."""
    comm = terms["commencementDate"]
    mk0 = month_key(comm)
    head = {"month": mk0, "date": comm, "kind": "slb", "memo": "Sale and leaseback: sale of the asset (IFRS for SMEs 20.32)"}
    lines = [("cash_payable", D(m["proceeds"]), D(0)), ("slb_asset", D(0), D(m["carryingAmount"])),
             ("slb_deferred_gain", D(0), D(m["deferredGain"])), ("slb_deferred_loss", D(m["deferredLoss"]), D(0))]
    now = sum((dr - cr for _, dr, cr in lines), D(0))
    lines.append(("slb_gain", -now if now < 0 else D(0), now if now > 0 else D(0)))
    out = [{**head, "account": a, "debit": s2(dr), "credit": s2(cr)} for a, dr, cr in lines if dr or cr]
    if m.get("carryingFunctional") not in (None, ""):  # a lease in another currency: the asset leaves the books as it was there
        for j in out:
            if j["account"] == "slb_asset":
                j["functional"] = s2(-D(m["carryingFunctional"]))
            if m.get("carryingRate") not in (None, ""):  # the sale is translated at the rate on its date (IAS 21.21)
                j["spot"] = str(m["carryingRate"])
    pl: dict[str, Decimal] = defaultdict(lambda: D(0))
    pl[mk0] += now
    for mk, (g, lo) in slb_releases(m, terms, changes).items():
        base = {"month": mk, "date": month_end(mk), "kind": "slb", "memo": "Sale and leaseback: deferred amount released (IFRS for SMEs 20.33-20.34)"}
        _pair(out, base, "slb_deferred_gain", "slb_gain", g)
        _pair(out, base, "slb_gain", "slb_deferred_loss", lo)
        pl[mk] += g - lo
    return out, dict(pl)


# ─── Data and booking ──────────────────────────────────────────────────────


async def framework_of(conn: Any, tenant_id: str) -> str:
    from sqlalchemy import select

    from komputy_workers.runtime.db import table

    et = table("lease_entities")
    return (await conn.execute(select(et.c.framework).where(et.c.tenant_id == tenant_id))).scalar() or "IFRS16"


def books_checksum(inputs: list[dict[str, Any]], dc: str, fw: str, row: Any) -> str:
    """The fingerprint stored with a lease's books. The nightly check works it out again, so both use this."""
    from komputy_workers.leases.common import checksum
    from komputy_workers.leases.domain.engine import ENGINE_VERSION

    key: dict[str, Any] = {"inputs": inputs, "dayCount": dc, "engine": ENGINE_VERSION}
    if fw == SMES:
        key |= {"framework": fw, "sme": [row.decision, row.facts] if row is not None else None}
    return checksum(key)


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
    return [v for i, v in enumerate(chain) if i == 0 or v.event not in ("index", *SUBLEASE_EVENTS)]


def capped_base(cl: dict[str, Any], first: Any, base: list[dict[str, Any]], sale: dict[str, Any] | None, dc: str) -> list[dict[str, Any]]:
    """20.9 at the start of a finance lease: the fair value, when it is below the present value of the payments."""
    fv_text = cl["facts"].get("fairValue") if cl["facts"].get("fairValue") not in (None, "") else (sale or {}).get("fairValue")
    fv = D(fv_text) if fv_text not in (None, "") else None
    capped = fair_value_rate(first.terms, D(base[0]["rate"]), fv, dc) if fv and fv > 0 else None
    if capped is None:
        return base
    cl["fairValueRate"] = str(capped)
    cl["reasons"] = [*cl["reasons"], f"The fair value is below the present value of the payments, so the lease is recorded at fair value: the implied rate is {capped * 100:.4f}% (20.9)."]
    return [{**base[0], "rate": str(capped)}, *base[1:]]


def released_books(c: Any, whole: Any, ops: list[dict[str, Any]]) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """(rows, journals) of a finance lease that became an operating lease. `c`: the finance lease, ended at the change;
    `whole`: the same lease without that end. The asset still has to be put back as agreed at the end of the lease, so
    its provision goes on unwinding. The months after the change have nothing else on the balance sheet."""
    on, last = ops[0]["start"], ops[-1]
    mk, end = month_key(on), month_key(last["start"] if last["event"] == "termination" else last["terms"]["endDate"])
    unwind = {r["month"]: r["provisionUnwind"] for r in whole.rows if mk <= r["month"] <= end}
    rows = [dict(r) for r in c.rows]
    blank = {**{k: "0.00" for k in rows[-1]}, "segment": rows[-1]["segment"], "hasEvent": False}
    while rows[-1]["month"] < end:
        m = next_month_key(rows[-1]["month"])
        rows.append({**blank, "month": m, "periodEnd": month_end(m)})
    for r in rows:
        if r["month"] >= mk:
            r["provisionUnwind"] = unwind.get(r["month"], "0.00")
    journals = [j for j in c.journals if j["kind"] != "unwind" or j["month"] < mk]
    return rows, [*journals, *[j for j in whole.journals if j["kind"] == "unwind" and mk <= j["month"] <= end]]


async def pinned(conn: Any, lease: Any, chain: list[Any], row: Any) -> Any:
    """The decision with the rate of the change it names: the company's rate on that day for the time left, kept from then
    on so that a later rate curve doesn't move the books."""
    from sqlalchemy import update

    from komputy_workers.leases.common import revised_rate
    from komputy_workers.runtime.db import metadata

    k = change_index(chain, row)
    if k is None or row.facts.get("changeRate"):
        return row
    rate = (await revised_rate(conn, lease, chain[k])).get("value")
    if not rate:
        return row
    facts = {**row.facts, "changeRate": rate}
    t = metadata.tables["lease_classifications"]
    await conn.execute(update(t).where(t.c.lease_id == lease.id).values(facts=facts))
    return SimpleNamespace(decision=row.decision, facts=facts)


async def sme_books(conn: Any, chain: list[Any], row: Any, dc: str) -> dict[str, Any]:
    """Treatment, classification, rows and journals of a lease under IFRS for SMEs."""
    from komputy_workers.leases.domain import sublease
    from komputy_workers.leases.domain.engine import compute
    from komputy_workers.leases.rules import params

    first = chain[0]
    sale = slb_facts(first.terms)
    if financing(first.terms):  # 23.51: no sale and no lease, a loan from the buyer
        from komputy_workers.leases.common import segment_inputs

        c = compute(segment_inputs(chain), dc)
        return {"treatment": "capitalised", "classification": financing_class(chain, c), "rows": c.rows, "journals": c.journals,
                "segments": [s.to_json() for s in c.segments], "ok": c.ok}
    sublet = let_out(chain[-1].terms)
    base = head_inputs(base_chain(chain))
    c0 = compute(base[:1], dc)
    seg0 = c0.segments[0]
    guide = await params(conn, "sme_lease_classification", first.terms["commencementDate"])
    cl = classify(first, seg0.L0 + seg0.prepaid, row, guide)
    slb_m = slb_measure(sale, cl["class"]) if sale else None
    if slb_m:
        cl["saleLeaseback"] = slb_m
    k = change_index(chain, row) if cl["class"] == "operating" else None
    out = released_index(chain, row)
    cl["changes"] = retest(chain, cl["facts"], guide, dc)
    if cl["class"] == "operating" and k is None:
        as_paid = cl["inflationLinked"]
        journals = operating_journals(head_inputs(chain), as_paid) + sublease.exempt_books(sublet)[1]
        if slb_m:
            journals += slb_journals(slb_m, first.terms, term_changes(chain))[0]
        return {"treatment": "operating_as_paid" if as_paid else "operating", "classification": cl, "rows": [],
                "journals": journals, "segments": [], "ok": True}
    if k is not None:
        rate, at_fair_value = change_rate(chain[k], cl["facts"], dc)
        cl |= {"changeFrom": chain[k].n, "changeDate": chain[k].effective_date.isoformat(), "changeRate": str(rate), "changeAtFairValue": at_fair_value}
        base = changed_inputs(chain, k, cl["facts"], dc)
        full = changed_inputs(chain, k, cl["facts"], dc, index_too=True)
    elif out is not None:
        cl |= {"changeFrom": chain[out].n, "changeDate": chain[out].effective_date.isoformat()}
        base = released_inputs(chain, out, cl["facts"], dc, cl)
        full = released_inputs(chain, out, cl["facts"], dc, index_too=True)
    else:
        base, full = capped_base(cl, first, base, sale, dc), head_inputs(chain)
        full[0] = base[0]
    sublet_too = False  # a finance sublease is part of the engine's run, with every other sublease of the lease
    if out is None:
        base, sublet_too = sublet_inputs(base, chain)
        if sublet_too:
            full = sublet_inputs(full, chain)[0]
    c = compute(base, dc)
    rows, journals = [dict(r) for r in c.rows], list(c.journals)
    treatment = "capitalised"
    if out is not None:
        ops = operating_inputs(chain, row)
        rows, journals = released_books(c, compute(base[:-1], dc), ops)
        journals += exempt_chain_expense(ops)
        treatment = "operating_as_paid" if ops[0]["asPaid"] else "operating"
    if slb_m:  # 20.33: the profit is deferred over the lease term; the leased asset is measured as any finance lease
        # A later change of class (20.8) leaves what the sale deferred as it was measured at the sale, with the class the
        # leaseback had then; only a change to the term moves when the rest of it is released.
        extra, pl = slb_journals(slb_m, first.terms, term_changes(chain))
        journals += extra
        left, mk0, still = D(slb_m["deferredGain"]) - D(slb_m["deferredLoss"]), month_key(first.terms["commencementDate"]), {}
        for mk in sorted(set(pl) | {r["month"] for r in rows}):
            left -= pl.get(mk, D(0)) - (D(slb_m["recognised"]) if mk == mk0 else D(0))
            still[mk] = left
        for r in rows:
            r["slbGain"], r["slbDeferred"] = s2(pl.get(r["month"], D(0))), s2(still[r["month"]])
    if len(base) < len(full):
        rent = contingent_rent(c.rows, compute(full, dc).rows)
        for r in rows:
            if r["month"] in rent:
                r["contingentRent"] = str(rent[r["month"]])
        journals += contingent_journals(rent)
    if not sublet_too:
        sublease.extend(rows, journals, sublet, first.terms["commencementDate"], dc, {})
    return {"treatment": treatment, "classification": cl, "rows": rows, "journals": journals, "segments": [s.to_json() for s in c.segments], "ok": c.ok}


async def books_table(conn: Any) -> Any:
    """lease_books, re-reflected if this worker started before migration 0013 (treatment) or 0024 (journals_checksum)."""
    from komputy_workers.runtime.db import metadata

    t = metadata.tables["lease_books"]
    if "treatment" not in t.c or "journals_checksum" not in t.c:
        await conn.run_sync(lambda c: metadata.reflect(c, only=["lease_books"], extend_existing=True))
        t = metadata.tables["lease_books"]
    return t


async def treatment_of(conn: Any, lease_id: str) -> str | None:
    from sqlalchemy import select

    t = await books_table(conn)
    return (await conn.execute(select(t.c.treatment).where(t.c.lease_id == lease_id))).scalar() if "treatment" in t.c else None
