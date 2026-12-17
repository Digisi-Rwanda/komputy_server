"""Sale and leaseback, seller-lessee: IFRS 16.98-103, with 102A (Lease Liability in a Sale and Leaseback, 2022).

Terms carry `saleLeaseback`: {isSale, carryingAmount, fairValue, proceeds, repurchasePrice?, carryingRate?}.

A lease in another currency: proceeds and fair value are in the lease's currency, the carrying amount stays in the
functional currency (the asset was on the books there), and carryingRate is the rate on the date of sale (functional
units per lease unit, IAS 21.21-22). The engine works with the carrying amount in the lease currency; the journal line
that derecognises the asset keeps its exact functional amount, and on translation the gain takes the difference.

The transfer is a sale (100(a)): the right-of-use asset is the part of the asset's carrying amount that the leaseback
keeps, carrying amount x (value of the leaseback / fair value), and only the gain on the rights transferred is
recognised. Proceeds above fair value are extra financing from the buyer (101(b)), repaid out of the rent; proceeds
below fair value are a prepayment of rent (101(a)). The adjustment is measured as proceeds less fair value (102(a)).

The transfer is not a sale (103): the asset stays on the books and the proceeds are a financial liability under
IFRS 9, at amortised cost, so the rent (and any repurchase price) repays it at its effective interest rate. Ended
early, either the company pays the loan off and keeps the asset: the loan's balance less what it pays is a gain or loss
(IFRS 9.3.3.3); or the buyer keeps the asset, which is sold that day (IFRS 15): the loan's balance, less what is paid
and less the asset's carrying amount then, is the gain or loss on the sale (terms saleLeaseback.ended, see sell_at_end).

The financing is a fixed share of each contractual payment, decided at commencement, so later remeasurements of the
lease never move it: 102A keeps the retained gain out of revised lease payments. A payment that falls away, because the
leaseback ends early or is shortened, or the rent drops below the financing's part of it, repays nothing any more: that
part of the liability is extinguished and what it stood at goes to profit or loss (IFRS 9.3.3.1 and 3.3.3). When the
transfer isn't a sale every payment is the financing's, so a change of the rent or the term is a change of the financial
liability itself, remeasured at its original effective interest rate (IFRS 9 B5.4.6), never a new lease.

An exempt leaseback (short-term or low value, 5-6) is measured the same way, but nothing goes on the balance sheet for
the lease: the rent, less the financing's share, is expensed straight-line, and the gain (or loss) on the rights the
leaseback keeps is deferred and released against that expense over the leaseback, so 100(a) still recognises only the
gain on the rights transferred (KPMG, Sale and leaseback handbook 2023, 3.2). A price below fair value is rent paid
in advance and is expensed with it. The buyer's financing is booked as for any sale and leaseback.

Changes to an exempt leaseback: what is expensed stays, and the rent still due and the amount still deferred are spread
over the term that is left; ended early, both go to the lease expense that day. When it stops qualifying (7) it goes onto
the balance sheet like any expensed lease, and the amount still deferred becomes part of the right-of-use asset, as
100(a) would have had it from the start (engine.put_on_balance).
"""

from __future__ import annotations

from collections import defaultdict
from dataclasses import dataclass, field
from decimal import Decimal, localcontext
from typing import Any

from komputy_workers.leases.domain.dates import add_days, month_key, next_month_key
from komputy_workers.leases.domain.engine import (
    ASSET_EVENTS,
    BOUNDARY,
    CTX,
    MONTH_END,
    ZERO,
    D,
    Flow,
    Point,
    build_cash_flows,
    contract_flows,
    df,
    exempt_chain_expense,
    exempt_walk,
    month_end_at,
    pos,
    r2,
    s2,
    tau,
)

ROW_KEYS = ("slbGain", "slbAdditions", "slbInterest", "slbPayments", "slbClosing")
RELEASED = "slbReleased"  # a column only a changed leaseback has: financing no longer due


@dataclass
class SaleLeaseback:
    is_sale: bool
    carrying: Decimal
    fair_value: Decimal
    proceeds: Decimal
    financing: Decimal  # 101(b) above fair value, or all the proceeds (103)
    prepayment: Decimal  # 101(a) below fair value
    rate: Decimal  # the lease's rate, or the effective interest rate when the transfer isn't a sale
    flows: list[Flow] = field(default_factory=list)  # the financing's part of each contractual payment
    rights: Decimal = ZERO  # what the leaseback is worth at commencement: lease payments + any prepayment
    rou: Decimal = ZERO  # 100(a): carrying amount x rights / fair value
    gain: Decimal = ZERO  # the gain (or loss) on the rights transferred
    carrying_functional: Decimal | None = None  # a lease in another currency: the carrying amount as it is on the books
    carrying_rate: Decimal | None = None
    exempt: bool = False  # the leaseback is short-term or low value (IFRS 16.5-6): no right-of-use asset or lease liability
    comm: str = ""  # the date of sale, where time starts for the financing
    dc: str = "periodic"
    # each later change: from when, the financing's payments still to come, and the liability it extinguished
    steps: list[tuple[Point, list[Flow], Decimal]] = field(default_factory=list)

    @property
    def deferred(self) -> Decimal:
        """An exempt leaseback: the gain on the rights kept (what 100(a) would leave in the right-of-use asset), less
        any rent paid in advance (101(a)). Positive is deferred income, negative a deferred cost; both reach the lease
        expense over the leaseback."""
        if not self.exempt or not self.fair_value:
            return ZERO
        with localcontext(CTX):
            return (self.fair_value - self.carrying) * self.rights / self.fair_value - self.prepayment

    def at_commencement(self, comm: str) -> Decimal:
        return sum((f.amount for f in self.flows if f.at <= comm), ZERO)

    def _worth(self, flows: list[Flow], pt: Point) -> Decimal:
        with localcontext(CTX):
            ts = tau(self.comm, pt[0], self.dc)
            return sum((f.amount * df(self.rate, tau(self.comm, f.at, self.dc) - ts) for f in flows if pos(f) > pt), ZERO)

    def balance(self, s: str | Point) -> Decimal:
        """Amortised cost at instant s (every flow at it paid) or at a Point such as a month end: the financing flows
        still to come, at the financing's rate. A change counts after its own Point, as everywhere in the engine."""
        pt = s if isinstance(s, tuple) else (s, BOUNDARY)
        flows = next((fl for p, fl, _ in reversed(self.steps) if p < pt), self.flows)
        return self._worth(flows, pt)

    def actual(self) -> list[Flow]:
        """The financing's payments as they turn out: up to each change those agreed before it, after it those it left."""
        out, flows, since = [], self.flows, None
        for p, later, _ in self.steps:
            out += [f for f in flows if (since is None or pos(f) > since) and pos(f) <= p]
            flows, since = later, p
        return out + [f for f in flows if since is None or pos(f) > since]

    def change(self, at: Point, contract: list[Flow], terms: dict[str, Any] | None) -> Decimal:
        """The contract pays `contract` after `at` (nothing when it ended). Keeps what still repays the financing and
        returns the liability extinguished, which is a gain (negative: the liability went up)."""
        now = [f for f in (self.steps[-1][1] if self.steps else self.flows) if pos(f) > at]
        if self.is_sale:
            due: dict[str, Decimal] = defaultdict(lambda: ZERO)
            for f in contract:
                due[f.at] += max(f.amount, ZERO)
            kept = []
            for f in now:
                take = min(f.amount, due[f.at])
                due[f.at] -= take
                if take:
                    kept.append(Flow(f.date, f.at, take, f.kind, f.manual))
        else:  # 103: whatever the contract pays repays the proceeds
            kept = [Flow(f.date, f.at, f.amount, "financing", f.manual) for f in contract]
            rp = D((facts(terms or {}) or {}).get("repurchasePrice")) if contract else ZERO
            if rp > 0 and terms:
                kept.append(Flow(terms["endDate"], add_days(terms["endDate"], 1), rp, "repurchase", False))
        if [(pos(f), f.amount) for f in kept] == [(pos(f), f.amount) for f in now]:
            return ZERO
        gone = self._worth(now, at) - self._worth(kept, at)
        self.steps.append((at, kept, gone))
        return gone

    def to_json(self) -> dict[str, Any]:
        return {
            "isSale": self.is_sale, "carryingAmount": s2(self.carrying), "fairValue": s2(self.fair_value),
            "proceeds": s2(self.proceeds), "financing": s2(self.financing), "prepayment": s2(self.prepayment),
            "rate": str(self.rate), "rights": s2(self.rights), "rou": s2(self.rou), "gain": s2(self.gain),
            **({"carryingFunctional": s2(self.carrying_functional), "carryingRate": str(self.carrying_rate)} if self.carrying_functional is not None else {}),
            **({"exempt": True, "rou": "0.00", "deferred": s2(self.deferred)} if self.exempt else {}),
            **({"released": s2(sum((x for _, _, x in self.steps), ZERO))} if self.steps else {}),
        }


def carrying(s: dict[str, Any]) -> tuple[Decimal, Decimal | None, Decimal | None]:
    """(carrying amount in the lease currency, as on the books or None, the rate or None)."""
    ca, rate = D(s.get("carryingAmount")), D(s.get("carryingRate"))
    if rate <= 0:
        return ca, None, None
    with localcontext(CTX):
        return ca / rate, ca, rate


END_OUTCOMES = ("kept", "sold")


def ended_sold(t: dict[str, Any]) -> dict[str, Any] | None:
    """How a transfer that wasn't a sale ended early, when the buyer kept the asset; else None."""
    s = facts(t)
    e = (s or {}).get("ended") if s is not None and not s["isSale"] else None
    return e if isinstance(e, dict) and e.get("outcome") == "sold" else None


def end_errors(e: Any, foreign: bool) -> dict[str, str]:
    """The early end of a transfer that wasn't a sale: what happened to the asset, and its carrying amount if sold."""
    if not isinstance(e, dict) or e.get("outcome") not in END_OUTCOMES:
        return {"slbEnd": ("The transfer wasn't a sale, so the asset is still on your books and the rent repays a loan from the buyer (IFRS 16.103). "
                           "Say what happened to the asset: you paid the loan off and keep it, or the buyer keeps it.")}
    if e["outcome"] == "kept":
        return {}
    try:
        ca, rate = D(e.get("carryingAmount")), D(e.get("carryingRate") or "0")
    except ArithmeticError:
        return {"slbEnd": "Enter the asset's carrying amount as a number."}
    if e.get("carryingAmount") in (None, "") or ca < 0:
        return {"slbEnd": "Enter what the asset stood at in your books that day (its carrying amount): it leaves them, sold to the buyer."}
    if foreign and rate <= 0:
        return {"slbRate": "Enter the exchange rate that day: your currency for one unit of the lease's."}
    if not foreign and rate:
        return {"slbRate": "The rent is in your own currency, so leave the exchange rate empty."}
    return {}


def sell_at_end(segs: list[Any], rows: list[dict[str, Any]], journals: list[dict[str, Any]]) -> None:
    """A transfer that wasn't a sale, ended early with the buyer keeping the asset: the asset is sold that day. Its
    carrying amount leaves the books, and the loan extinguished and anything paid make up the gain or loss on the sale,
    booked to the sale and leaseback's gain account rather than as a lease change."""
    last = segs[-1] if segs else None
    e = ended_sold(last.terms) if last is not None and last.event == "termination" else None
    if e is None:
        return
    ca, ca_fn, rate = carrying(e)
    mk = month_key(last.start)
    row = next((r for r in rows if r["month"] == mk), None)
    if row is None:
        return
    for j in journals:
        if j["month"] == mk and j["kind"] in ("slb_change", "derecognition") and j["account"] == "modification_gain_loss":
            j["account"] = "slb_gain"
    base = {"month": mk, "date": row["periodEnd"], "kind": "slb_sold", "memo": "Sale and leaseback ended: the buyer keeps the asset, sold that day (IFRS 16.103)"}
    out = {**base, "account": "slb_asset", "debit": "0.00", "credit": s2(r2(ca))}
    if ca_fn is not None:
        out["functional"] = s2(-r2(ca_fn))
        out["spot"] = str(rate)
    if ca:
        journals += [{**base, "account": "slb_gain", "debit": s2(r2(ca)), "credit": "0.00", **({"spot": str(rate)} if rate is not None else {})}, out]
    row["slbGain"] = s2(D(row.get("slbGain") or "0") + D(row.get("gainLoss") or "0") - r2(ca))
    row["gainLoss"] = "0.00"


def facts(t: dict[str, Any]) -> dict[str, Any] | None:
    s = t.get("saleLeaseback")
    return s if isinstance(s, dict) and s.get("isSale") is not None else None


def errors(t: dict[str, Any]) -> dict[str, str]:
    """What the wizard and the validator say before anything is calculated."""
    s = facts(t)
    if s is None:
        return {}
    e: dict[str, str] = {}
    pr = D(s.get("proceeds"))
    if pr <= 0:
        e["slbProceeds"] = "Enter what the buyer paid."
    if s["isSale"]:
        if D(s.get("fairValue")) <= 0:
            e["slbFairValue"] = "Enter the asset's fair value on the date of sale."
        if D(s.get("carryingAmount")) < 0:
            e["slbCarrying"] = "The carrying amount can't be negative."
        if D(s.get("carryingRate")) < 0:
            e["slbRate"] = "The exchange rate can't be negative."
    else:
        if D(s.get("repurchasePrice")) < 0:
            e["slbRepurchase"] = "The repurchase price can't be negative."
        if D(t.get("initialDirectCosts")) or D(t.get("restorationEstimate")):
            e["slb"] = "When the transfer isn't a sale the asset stays on your books: there's no right-of-use asset to add costs to."
    if D(t.get("prepaidBeforeCommencement")) or D(t.get("incentivesReceived")):
        e["slb"] = "A sale and leaseback has no rent paid before the start and no incentives: the sale price carries them."
    return e


def _pv(flows: list[Flow], rate: Decimal, comm: str, dc: str) -> Decimal:
    with localcontext(CTX):
        return sum((f.amount * df(rate, tau(comm, f.at, dc)) for f in flows if f.at >= comm), ZERO)


def _effective_rate(flows: list[Flow], target: Decimal, comm: str, dc: str) -> Decimal:
    """IFRS 9 effective interest rate: the rate at which the payments are worth exactly the proceeds."""
    lo, hi = Decimal("-0.99"), Decimal("10")
    with localcontext(CTX):
        for _ in range(200):
            mid = (lo + hi) / 2
            if _pv(flows, mid, comm, dc) > target:
                lo = mid
            else:
                hi = mid
        return ((lo + hi) / 2).quantize(Decimal("1e-12"))


def measure(t: dict[str, Any], flows: list[Flow], rate: Decimal, dc: str) -> tuple[SaleLeaseback | None, list[Flow]]:
    """Split the contractual flows into the financing and the lease. Returns (SaleLeaseback or None, lease flows)."""
    s = facts(t)
    if s is None:
        return None, flows
    comm, end = t["commencementDate"], add_days(t["endDate"], 1)
    pr, fv = D(s.get("proceeds")), D(s.get("fairValue"))
    ca, ca_fn, ca_rate = carrying(s)
    with localcontext(CTX):
        if not s["isSale"]:
            fin_flows = [Flow(f.date, f.at, f.amount, "financing", f.manual) for f in flows]
            rp = D(s.get("repurchasePrice"))
            if rp > 0:
                fin_flows.append(Flow(t["endDate"], end, rp, "repurchase", False))
            if sum((f.amount for f in fin_flows), ZERO) < pr:
                raise ValueError("the payments and repurchase price add up to less than the proceeds, so this can't be a financing")
            sl = SaleLeaseback(False, ca, fv, pr, pr, ZERO, _effective_rate(fin_flows, pr, comm, dc), fin_flows, carrying_functional=ca_fn, carrying_rate=ca_rate, comm=comm, dc=dc)
            return sl, [Flow(f.date, f.at, ZERO, f.kind, f.manual) for f in flows]
        total = _pv(flows, rate, comm, dc)
        fin, pre = max(pr - fv, ZERO), max(fv - pr, ZERO)
        if fin >= total:
            raise ValueError("the price above fair value is more than the leaseback payments are worth: check the fair value")
        share = fin / total if total else ZERO
        fin_flows = [Flow(f.date, f.at, f.amount * share, "financing", f.manual) for f in flows] if fin else []
        lease = [Flow(f.date, f.at, f.amount - f.amount * share, f.kind, f.manual) for f in flows]
        sl = SaleLeaseback(True, ca, fv, pr, fin, pre, rate, fin_flows, carrying_functional=ca_fn, carrying_rate=ca_rate, comm=comm, dc=dc)
        sl.rights = total - fin + pre
        if sl.rights > fv:
            raise ValueError("the leaseback is worth more than the asset's fair value: check the fair value, the payments or the rate")
        sl.rou = ca * sl.rights / fv
        sl.gain = (fv - ca) * (fv - sl.rights) / fv
        return sl, lease


def lease_part(sl: SaleLeaseback | None, flows: list[Flow]) -> list[Flow]:
    """The contract's flows less the part of each that repays the financing (by instant)."""
    if sl is None:
        return flows
    due: dict[str, Decimal] = defaultdict(lambda: ZERO)
    for f in sl.actual():
        if f.kind != "repurchase":
            due[f.at] += f.amount
    out = []
    for f in flows:
        take = min(due[f.at], f.amount) if f.amount > 0 else ZERO
        due[f.at] -= take
        out.append(Flow(f.date, f.at, f.amount - take, f.kind, f.manual))
    return out


def schedule(sl: SaleLeaseback, rows: list[dict[str, Any]], gain: Decimal) -> None:
    """Adds the financing to each month: opening at commencement, interest, payments, what a change extinguished, closing
    (cumulative rounding).
    `gain` is the commencement entry's balancing line, so the notes and the journal agree to the cent."""
    if not rows:
        return
    comm, flows = sl.comm, sl.actual()
    with localcontext(CTX):
        paid_cum = gone_cum = ZERO
        closing = ZERO
        for i, r in enumerate(rows):
            mk = r["month"]
            a: Point = (comm, BOUNDARY) if i == 0 else month_end_at(f"{mk}-01")
            b: Point = month_end_at(f"{next_month_key(mk)}-01")
            if i == len(rows) - 1:  # the last row takes whatever is still owed (a repurchase after the last month)
                b = (max(b[0], max((f.at for f in flows), default=b[0])), BOUNDARY)
            paid = sum((f.amount for f in flows if a < pos(f) <= b), ZERO)
            add = r2(sl.balance(comm)) if i == 0 else ZERO
            gone = sum((x for p, _, x in sl.steps if month_key(p[0]) == mk), ZERO)
            released = r2(gone_cum + gone) - r2(gone_cum)
            gone_cum += gone
            payments = r2(paid_cum + paid) - r2(paid_cum)
            paid_cum += paid
            opening = closing
            closing = r2(sl.balance(b))
            r["slbGain"] = s2(gain if i == 0 and month_key(comm) == mk else ZERO)
            r["slbAdditions"] = s2(add)
            r["slbPayments"] = s2(payments)
            r["slbInterest"] = s2(closing - opening - add + payments + released)
            r["slbClosing"] = s2(closing)
            if sl.steps:
                r[RELEASED] = s2(released)
                if "gainLoss" in r:
                    r["gainLoss"] = s2(D(r["gainLoss"]) + released)


def initial_lines(sl: SaleLeaseback, comm: str, L0: Decimal, R0: Decimal, prepaid: Decimal, idc: Decimal, restoration: Decimal) -> list[list[Any]]:
    """The commencement entry. The gain is the balancing line, so cents from rounding land in it."""
    paid_now = prepaid + sl.at_commencement(comm)
    lines: list[list[Any]] = [
        ["cash_payable", r2(sl.proceeds - paid_now), ZERO],
        ["rou_cost", r2(R0), ZERO],
        ["slb_asset", ZERO, r2(sl.carrying) if sl.is_sale else ZERO],
        ["lease_liability", ZERO, r2(L0)],
        ["slb_financing", ZERO, r2(sl.financing - sl.at_commencement(comm))],
        ["idc_clearing", ZERO, r2(idc)],
        ["restoration_provision", ZERO, r2(restoration)],
    ]
    if lines[0][1] < 0:
        lines[0] = ["cash_payable", ZERO, -lines[0][1]]
    bal = sum((x[1] - x[2] for x in lines), ZERO)
    lines.append(["slb_gain", -bal if bal < 0 else ZERO, bal if bal > 0 else ZERO])
    return lines


def followed(inputs: list[dict[str, Any]], dc: str) -> tuple[SaleLeaseback, list[dict[str, Any]]]:
    """An exempt leaseback with its changes: the sale, with the financing followed through each of them, and the inputs
    carrying what the financing takes out of the contract's payments up to each ("financing", see engine.exempt_walk)."""
    first = inputs[0]["terms"]
    s = facts(first)
    if s is None or not s["isSale"]:
        raise ValueError("only a transfer that is a sale has a leaseback to exempt")
    sl, _ = measure(first, build_cash_flows(first), D(inputs[0]["rate"]), dc)
    assert sl is not None
    sl.exempt = True
    out = []
    for i, x in enumerate(inputs):
        if i and x.get("event") not in ASSET_EVENTS:
            at: Point = (x["start"], MONTH_END)
            sl.change(at, [] if x["event"] == "termination" else [f for f in contract_flows(inputs[: i + 1]) if pos(f) > at], x["terms"])
        out.append({**x, "financing": sum((f.amount for f in sl.actual()), ZERO)})
    return sl, out


def deferred_left(sl: SaleLeaseback, segs: list[dict[str, Any]], until: str) -> Decimal:
    """What is still deferred on the day `until`, signed as SaleLeaseback.deferred."""
    dfr = r2(sl.deferred)
    return dfr - r2(exempt_walk(segs, until, dfr)[1])


def expensed_journals(sl: SaleLeaseback, segs: list[dict[str, Any]], until: str | None = None) -> list[dict[str, Any]]:
    """The sale, the rent as a straight-line expense and the deferred amount released against it, up to `until` (the day
    the leaseback goes onto the balance sheet). `segs` come from followed(). The buyer's financing isn't here."""
    from komputy_workers.leases.domain.engine import _pair

    comm = sl.comm
    out: list[dict[str, Any]] = []

    # the sale: the asset leaves, the financing comes in, the gain on the rights kept waits; the gain is the balance
    fin_now = sl.at_commencement(comm)
    dfr = r2(sl.deferred)
    lines: list[list[Any]] = [
        ["cash_payable", r2(sl.proceeds - fin_now), ZERO],
        ["slb_asset", ZERO, r2(sl.carrying)],
        ["slb_financing", ZERO, r2(sl.financing - fin_now)],
        ["slb_deferred_gain", ZERO, dfr] if dfr > 0 else ["slb_deferred_loss", -dfr, ZERO],
    ]
    bal = sum((x[1] - x[2] for x in lines), ZERO)
    lines.append(["slb_gain", -bal if bal < 0 else ZERO, bal if bal > 0 else ZERO])
    mk0 = month_key(comm)
    for acc, dr, cr in lines:
        if dr or cr:
            j = {"month": mk0, "date": add_days(f"{next_month_key(mk0)}-01", -1), "kind": "initial",
                 "memo": "Sale and leaseback: the sale (the leaseback is exempt, IFRS 16.6)", "account": acc, "debit": s2(dr), "credit": s2(cr)}
            if acc == "slb_asset" and sl.carrying_functional is not None:  # a lease in another currency
                j["functional"] = s2(-r2(sl.carrying_functional))
            if sl.carrying_rate is not None:  # the sale is translated at the rate on its date (IAS 21.21)
                j["spot"] = str(sl.carrying_rate)
            out.append(j)

    # the rent the lease keeps: straight-line over the leaseback (6)
    out += exempt_chain_expense(segs, until)

    # the deferred amount reaches the lease expense on the same straight line, to the cent by the end
    memo = ("Sale and leaseback: the gain on the rights you kept, released against the rent (IFRS 16.100(a))" if dfr > 0
            else "Sale and leaseback: the loss on the rights you kept, and any rent paid in advance, added to the rent (IFRS 16.100(a), 101(a))")
    prev = ZERO
    for mk, _, cum in exempt_walk(segs, until, dfr)[0]:
        base = {"month": mk, "date": add_days(f"{next_month_key(mk)}-01", -1), "kind": "slb_release", "memo": memo}
        amt = r2(cum) - r2(prev)
        if dfr > 0:
            _pair(out, base, "slb_deferred_gain", "lease_expense", amt)
        else:
            _pair(out, base, "lease_expense", "slb_deferred_loss", -amt)
        prev = cum
    return out


def financing_journals(r: dict[str, Any]) -> list[dict[str, Any]]:
    """A month of the buyer's financing: interest, what the rent repaid, and what a change extinguished."""
    from komputy_workers.leases.domain.engine import _pair

    out: list[dict[str, Any]] = []
    base = {"month": r["month"], "date": add_days(f"{next_month_key(r['month'])}-01", -1)}
    _pair(out, {**base, "kind": "slb_interest", "memo": "Sale and leaseback financing: interest"}, "slb_interest", "slb_financing", D(r.get("slbInterest")))
    _pair(out, {**base, "kind": "slb_payment", "memo": "Sale and leaseback financing: repaid from the rent"}, "slb_financing", "cash_payable", D(r.get("slbPayments")))
    _pair(out, {**base, "kind": "slb_change", "memo": "Sale and leaseback financing: the change in what is still owed (IFRS 9.3.3.3)"}, "slb_financing", "modification_gain_loss", D(r.get(RELEASED)))
    return out


def exempt_books(inputs: list[dict[str, Any]], dc: str) -> tuple[SaleLeaseback, list[dict[str, Any]]]:
    """An exempt leaseback (IFRS 16.5-6) of a transfer that is a sale, with its changes: the sale, the rent as a
    straight-line expense with the deferred gain on the rights kept released against it, and the buyer's financing,
    month by month, as for any sale and leaseback (101(b))."""
    sl, segs = followed(inputs, dc)
    out = expensed_journals(sl, segs)
    if sl.flows:
        last = segs[-1]
        rows: list[dict[str, Any]] = []
        mk, end = month_key(sl.comm), month_key(last["start"] if last["event"] == "termination" else last["terms"]["endDate"])
        while mk <= end:
            rows.append({"month": mk})
            mk = next_month_key(mk)
        schedule(sl, rows, ZERO)
        for r in rows:
            out += financing_journals(r)
    return sl, out


__all__ = ["ROW_KEYS", "SaleLeaseback", "carrying", "errors", "exempt_books", "facts", "followed", "initial_lines", "lease_part", "measure", "schedule"]
