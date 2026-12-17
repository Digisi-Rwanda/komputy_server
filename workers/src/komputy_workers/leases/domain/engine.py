"""IFRS 16 lessee engine: authoritative server port of web src/lib/leases/engine.ts.

Same algorithm, same JSON shapes (camelCase terms in, camelCase string amounts out) so the
browser preview and the server agree to the cent; tests/fixtures/leases_golden.json is shared.

Model: a lease is a chain of segments. Segment 0 starts at commencement; every approved event
starts a new segment at its effective date. Within a segment L(s) is the PV of remaining flows,
so interest over (a, b] = L(b) − L(a) + payments in (a, b] and telescopes to Σpayments − L0.
Instants are ISO dates meaning "start of that day": an arrears payment shown on 31 Dec happens at
the 1 Jan instant, so the k-th periodic payment sits exactly k periods after commencement.
"""

from __future__ import annotations

import bisect
from dataclasses import dataclass, field, replace
from decimal import ROUND_FLOOR, ROUND_HALF_EVEN, ROUND_HALF_UP, Context, Decimal, localcontext
from typing import Any

from komputy_workers.leases.domain.dates import (
    add_days,
    add_months,
    days_between,
    month_key,
    months_between,
    next_month_key,
)

ENGINE_VERSION = "leases-1.0.0"
CTX = Context(prec=34, rounding=ROUND_HALF_EVEN)
ZERO = Decimal(0)
ONE = Decimal(1)
FREQ_MONTHS = {"monthly": 1, "quarterly": 3, "semiannual": 6, "annual": 12}
MATURITY_BUCKETS = ["≤ 1 year", "1 to 2 years", "2 to 5 years", "> 5 years"]

ACCOUNT_LABELS = {
    "rou_cost": "Right of use asset: cost",
    "rou_accdep": "Right of use asset: accumulated depreciation",
    "lease_liability": "Lease liability",
    "interest_expense": "Interest expense: leases",
    "depreciation_expense": "Depreciation expense: ROU",
    "cash_payable": "Cash / accounts payable",
    "restoration_provision": "Restoration provision",
    "idc_clearing": "Initial direct costs clearing",
    "incentive_receivable": "Lease incentive received",
    "modification_gain_loss": "Gain / loss on lease modification",
    "lease_expense": "Lease expense (exempt leases)",
    "slb_asset": "Asset sold in sale and leaseback (carrying amount)",
    "slb_financing": "Sale and leaseback financing",
    "slb_interest": "Interest expense: sale and leaseback financing",
    "slb_gain": "Gain / loss on sale and leaseback",
    "slb_deferred_gain": "Deferred gain on sale and leaseback",
    "slb_deferred_loss": "Deferred loss on sale and leaseback",
    "fx_gain_loss": "Exchange differences: leases",
    "variable_lease_expense": "Variable lease expense (not in the liability)",
    "sublease_receivable": "Net investment in subleases",
    "sublease_accrued": "Sublease rent accrued (operating subleases)",
    "sublease_cash": "Cash / accounts receivable: sublease rent",
    "sublease_income": "Sublease income (operating subleases)",
    "sublease_finance_income": "Finance income on subleases",
    "sublease_gain_loss": "Gain / loss on finance subleases",
    "impairment_loss": "Impairment of right of use assets",
}


def D(v: Any) -> Decimal:
    if isinstance(v, Decimal):
        return v
    if v is None or v == "":
        return ZERO
    return Decimal(str(v))


def r2(d: Decimal) -> Decimal:
    q = d.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
    return abs(q) if q == 0 else q  # never "-0.00"


def s2(d: Decimal) -> str:
    return f"{r2(d):.2f}"


def _max(a: str, b: str) -> str:
    return a if a > b else b


def _min(a: str, b: str) -> str:
    return a if a < b else b


# ─── Cash flows ────────────────────────────────────────────────────────────


@dataclass
class Flow:
    date: str
    at: str
    amount: Decimal
    kind: str
    manual: bool

    def to_json(self) -> dict[str, Any]:
        return {
            "date": self.date,
            "at": self.at,
            "amount": s2(self.amount),
            "kind": self.kind,
            "manual": self.manual,
        }


def build_cash_flows(t: dict[str, Any]) -> list[Flow]:
    """Dated cash flows, sorted by instant (ties keep generation order)."""
    flows: list[Flow] = []
    comm, end_date = t["commencementDate"], t["endDate"]
    end_instant = add_days(end_date, 1)
    rule = t.get("paymentRule")
    with localcontext(CTX):
        if rule and D(rule.get("amount")) > 0:
            pm = FREQ_MONTHS[rule["frequency"]]
            day = int(comm[8:])
            free_until = add_months(comm, int(rule.get("rentFreeMonths") or 0), day)
            steps = sorted(rule.get("amountSteps") or [], key=lambda s: s["from"])
            esc = rule.get("escalation") or {"type": "none"}
            fixed = esc.get("type") == "fixed_pct" and esc.get("everyMonths") and esc.get("pct")

            def esc_steps(d: str) -> int:
                if not fixed:
                    return 0
                v = months_between(comm, d) / Decimal(esc["everyMonths"]) + Decimal("1e-9")
                return int(v.to_integral_value(rounding=ROUND_FLOOR))

            k = 1
            while True:
                start = add_months(comm, (k - 1) * pm, day)
                if start >= end_instant:
                    break
                full = add_months(comm, k * pm, day)
                nxt = _min(full, end_instant)
                shown = start if rule["timing"] == "advance" else add_days(nxt, -1)
                at = start if rule["timing"] == "advance" else nxt
                k += 1
                if start < free_until:
                    continue
                base, base_steps = D(rule["amount"]), 0
                for s in (
                    steps
                ):  # CPI / renegotiated rent resets the base; fixed escalation continues from it
                    if shown >= s["from"]:
                        base, base_steps = D(s["amount"]), esc_steps(s["from"])
                amount = base
                if fixed:
                    amount = amount * (ONE + D(esc["pct"])) ** (esc_steps(start) - base_steps)
                if nxt < full:  # stub final period pays pro-rata
                    amount = amount * days_between(start, nxt) / days_between(start, full)
                if not t.get("separateNonLease", True):
                    amount += D(t.get("nonLeasePerPayment"))
                flows.append(Flow(shown, at, r2(amount), "fixed", False))
        for m in t.get("manualLines") or []:
            at = m["date"] if m.get("endOfDay") is False else add_days(m["date"], 1)
            flows.append(Flow(m["date"], at, D(m["amount"]), m.get("kind") or "fixed", True))
    flows.sort(key=lambda f: f.at)  # stable
    return flows


# ─── Where a payment falls against a month end ─────────────────────────────
#
# A payment is discounted from its instant `at`. One due at the start of a day (in advance, or a manual line that is not
# end of day) has at == date; one due at the end of a day (in arrears) has at == date + 1. Both kinds can share an
# instant with a month end: rent in advance due on 1 December and rent in arrears for November are both at 1 December
# 00:00. A month end sits between them, so each lands in the month it is due: November's arrears rent in November and
# December's advance rent in December, still owed in November's closing liability. The start of the lease sits after both
# (BOUNDARY): rent due that day is paid at commencement. A change takes effect between them, like a month end: rent due
# that day is paid on the new terms (Segment.opens).
END_OF_DAY, MONTH_END, START_OF_DAY, BOUNDARY = 0, 1, 2, 3
Point = tuple[str, int]


def pos(f: Flow) -> Point:
    return (f.at, START_OF_DAY if f.date == f.at else END_OF_DAY)


def month_end_at(s: str) -> Point:
    return (s, MONTH_END)


# ─── Time & discounting ────────────────────────────────────────────────────


def tau(comm: str, at: str, dc: str) -> Decimal:
    with localcontext(CTX):
        if dc == "periodic":
            return months_between(comm, at) / 12
        return Decimal(days_between(comm, at)) / 365


def df(rate: Decimal, years: Decimal) -> Decimal:
    with localcontext(CTX):
        return (ONE + rate) ** (-years)


def pv_at(flows: list[Flow], s: str, rate: Decimal, comm: str, dc: str) -> Decimal:
    with localcontext(CTX):
        ts = tau(comm, s, dc)
        return sum((f.amount * df(rate, tau(comm, f.at, dc) - ts) for f in flows if f.at > s), ZERO)


# ─── Segments ──────────────────────────────────────────────────────────────


@dataclass
class Segment:
    start: str
    end: str
    dep_end: str
    rate: Decimal
    flows: list[Flow]
    terms: dict[str, Any]
    event: str
    L0: Decimal = ZERO
    R0: Decimal = ZERO
    liab_before: Decimal = ZERO
    rou_before: Decimal = ZERO
    derec_liab: Decimal = ZERO
    derec_rou: Decimal = ZERO
    liab_adj: Decimal = ZERO
    rou_adj: Decimal = ZERO
    gain_loss: Decimal = ZERO
    penalty: Decimal = ZERO
    prepaid: Decimal = ZERO
    idc: Decimal = ZERO
    incentives: Decimal = ZERO
    restoration_pv: Decimal = ZERO
    slb: Any = None  # domain.slb.SaleLeaseback on segment 0 of a sale and leaseback
    loan_before: Decimal = ZERO  # the buyer's financing as it stood before the change
    slb_released: Decimal = ZERO  # the buyer's financing this change extinguished (IFRS 9.3.3.3)
    deferred: Decimal = ZERO  # a leaseback that was expensed: the gain on the rights kept that was still deferred
    moved: bool = False  # segment 0 of a lease that was expensed until then (put_on_balance)
    impairment: Decimal = ZERO  # written off the asset when the segment starts (IAS 36); negative: an earlier loss taken back
    impairment_functional: Decimal | None = None  # the same in the functional currency, for a lease in another one
    # What the segment starts after on its first day. At commencement the rent due that day is in the asset (24(b)), so it
    # starts after it. A change starts before it: a new rent from 1 July is the rent paid in advance on 1 July, and a lease
    # ended from then owes no July rent. Rent in arrears up to the day before stays on the old terms.
    opens: int = BOUNDARY
    dep_from: str = ""  # the asset's carrying amount R0 is at this instant; "" = at the start
    _idx: tuple[list[Point], list[Decimal]] | None = field(default=None, repr=False)

    def to_json(self) -> dict[str, Any]:
        return {
            "start": self.start,
            "end": self.end,
            "event": self.event,
            "rate": str(self.rate),
            "L0": s2(self.L0),
            "R0": s2(self.R0),
            "liabBefore": s2(self.liab_before),
            "rouBefore": s2(self.rou_before),
            "derecLiab": s2(self.derec_liab),
            "derecRou": s2(self.derec_rou),
            "liabAdj": s2(self.liab_adj),
            "rouAdj": s2(self.rou_adj),
            "gainLoss": s2(self.gain_loss + self.slb_released),
            "penalty": s2(self.penalty),
            **({"slb": self.slb.to_json()} if self.slb is not None else {}),
            **({"loanBefore": s2(self.loan_before), "loanAfter": s2(self.loan_before - self.slb_released)} if self.loan_before else {}),
            **({"deferred": s2(self.deferred)} if self.deferred else {}),
            **({"moved": True, "carried": s2(self.prepaid)} if self.moved else {}),
            **({"impairment": s2(self.impairment)} if self.event == "impairment" else {}),
        }


def _liability_at(seg: Segment, s: str | Point, comm: str, dc: str) -> Decimal:
    """L(s) = (1+r)^τ(s) · Σ_{pos_i > s} CF_i·(1+r)^-τ(at_i): one power per call. `s` is an instant (a segment
    boundary: every payment at it is paid) or a Point, such as a month end."""
    with localcontext(CTX):
        if seg._idx is None:
            flows = sorted(seg.flows, key=pos)
            w = [f.amount * df(seg.rate, tau(comm, f.at, dc)) for f in flows]
            suffix = [ZERO] * (len(w) + 1)
            for i in range(len(w) - 1, -1, -1):
                suffix[i] = suffix[i + 1] + w[i]
            seg._idx = ([pos(f) for f in flows], suffix)
        keys, suffix = seg._idx
        pt = max(s if isinstance(s, tuple) else (s, BOUNDARY), (seg.start, seg.opens))
        lo = bisect.bisect_right(keys, pt)
        return suffix[lo] * (ONE + seg.rate) ** tau(comm, pt[0], dc)


def _rou_at(seg: Segment, s: str, comm: str, dc: str) -> Decimal:
    with localcontext(CTX):
        t0, t1 = tau(comm, seg.dep_from or seg.start, dc), tau(comm, seg.dep_end, dc)
        if t1 <= t0:
            return ZERO
        ts = max(t0, min(t1, tau(comm, s, dc)))
        return seg.R0 * (ONE - (ts - t0) / (t1 - t0))


SUBLEASE_EVENTS = ("sublease", "sublease_end")  # they move the right-of-use asset, never the head lease's liability
ASSET_EVENTS = (*SUBLEASE_EVENTS, "impairment")  # nor does writing the asset down: the rent and what is owed stay


def _impair(seg: Segment, prev: Segment, comm: str, dc: str) -> None:
    """IAS 36.59 and 63: the loss recorded on the terms comes off the asset at the close of the day it was tested on."""
    rec = next((x for x in reversed(seg.terms.get("impairments") or []) if x["date"] == seg.start), None)
    if rec is None:
        raise ValueError(f"no impairment recorded on {seg.start}")
    seg.dep_from = add_days(seg.start, 1)
    seg.rou_before = _rou_at(prev, seg.dep_from, comm, dc)
    loss = D(rec["loss"])
    left = seg.rou_before - loss
    if abs(left) < Decimal("0.005"):  # written off entirely, to the cent
        left = ZERO
    if left < 0:
        raise ValueError(f"the impairment on {seg.start} is more than the asset's carrying amount")
    seg.impairment = seg.rou_before - left
    seg.impairment_functional = D(rec["functionalLoss"]) if rec.get("functionalLoss") not in (None, "") else None
    seg.R0 = left


def build_segments(inputs: list[dict[str, Any]], day_count: str) -> list[Segment]:
    """inputs: [{start, terms, rate, event, scopeDecrease?, terminationPenalty?}]"""
    from komputy_workers.leases.domain import slb

    if not inputs:
        return []
    comm = inputs[0]["start"] if inputs[0].get("moved") else inputs[0]["terms"]["commencementDate"]
    out: list[Segment] = []
    with localcontext(CTX):
        for i, inp in enumerate(inputs):
            t, ev = inp["terms"], inp["event"]
            rate = out[-1].rate if ev == "impairment" and out else D(inp["rate"])
            opens = BOUNDARY if inp["start"] == comm else MONTH_END  # see Segment.opens
            flows = (
                []
                if ev == "termination"
                else [f for f in build_cash_flows(t) if i == 0 or pos(f) > (inp["start"], opens)]
            )
            sale = None
            released = loan = ZERO
            if i == 0 and inp.get("slb") is not None:  # a leaseback that was expensed until now (put_on_balance)
                sale = replace(inp["slb"], steps=list(inp["slb"].steps))
                flows = slb.lease_part(sale, flows)
                released = next((x for p, _, x in sale.steps if p[0] == inp["start"]), ZERO)
                loan = sale.balance((inp["start"], MONTH_END))
            elif i == 0:  # a sale and leaseback: the financing's share of the rent never reaches the lease
                sale, flows = slb.measure(t, flows, rate, day_count)
            elif out[0].slb is not None:  # the financing goes on as agreed at the start, as far as the rent still pays it
                loan = out[0].slb.balance((inp["start"], opens))
                if ev not in ASSET_EVENTS:
                    released = out[0].slb.change((inp["start"], opens), flows, t)
                flows = slb.lease_part(out[0].slb, flows)
            end = add_days(t["endDate"], 1)
            dep_end = add_days(t["usefulLifeEnd"], 1) if t.get("usefulLifeEnd") else end
            seg = Segment(
                inp["start"],
                inp["start"] if ev == "termination" else end,
                dep_end,
                rate,
                flows,
                t,
                ev,
                loan_before=loan,
                slb_released=released,
            )
            if i == 0:
                seg.L0 = pv_at(flows, comm, rate, comm, day_count)
                seg.prepaid = sum((f.amount for f in flows if f.at <= comm), ZERO) + D(
                    t.get("prepaidBeforeCommencement")
                )
                seg.restoration_pv = D(t.get("restorationEstimate")) * df(
                    rate, tau(comm, end, day_count)
                )
                seg.idc = D(t.get("initialDirectCosts"))
                seg.incentives = D(t.get("incentivesReceived"))
                seg.R0 = seg.L0 + seg.prepaid - seg.incentives + seg.idc + seg.restoration_pv
                seg.moved = bool(inp.get("moved"))
                if seg.moved and sale is not None:  # what was still deferred is in the asset, as 100(a) has it
                    seg.slb, seg.deferred = sale, D(inp.get("deferred"))
                    seg.R0 = r2(seg.L0) + r2(seg.prepaid) + r2(seg.restoration_pv) - seg.deferred  # its parts as posted, to the cent
                    if seg.R0 < 0:  # an asset can't be less than nothing; the rest goes to profit or loss
                        seg.gain_loss, seg.R0 = -seg.R0, ZERO
                elif sale is not None:  # 100(a): the retained share of the carrying amount; 103: no right-of-use asset
                    seg.slb = sale
                    seg.R0 = sale.rou + seg.idc + seg.restoration_pv if sale.is_sale else ZERO
                out.append(seg)
                continue
            prev = out[i - 1]
            seg.opens = opens
            seg.liab_before = _liability_at(prev, (inp["start"], opens), comm, day_count)
            seg.rou_before = _rou_at(prev, inp["start"], comm, day_count)
            f = ONE if ev == "termination" else D(inp.get("scopeDecrease"))
            # a finance sublease passes on part of the right-of-use asset; the head lease's liability stays (B58(b))
            seg.derec_liab = ZERO if ev in SUBLEASE_EVENTS else seg.liab_before * f
            seg.derec_rou = seg.rou_before * f
            if ev == "sublease_end":  # a finance sublease that ends early gives its share of the asset back (80(a)(ii))
                from komputy_workers.leases.domain import sublease

                seg.derec_rou = -sublease.returned(t, inp["start"], comm, day_count)
            seg.penalty = D(inp.get("terminationPenalty"))
            gain = seg.derec_liab - seg.penalty - (ZERO if ev in SUBLEASE_EVENTS else seg.derec_rou)  # sublease.py books its gain
            seg.L0 = (
                ZERO if ev == "termination"
                else pv_at(flows, inp["start"], rate, comm, day_count) + sum((f.amount for f in flows if f.at == inp["start"]), ZERO)
            )
            seg.liab_adj = (
                ZERO if ev == "termination" else seg.L0 - (seg.liab_before - seg.derec_liab)
            )
            rou_adj = seg.liab_adj
            rou_mid = seg.rou_before - seg.derec_rou
            if rou_mid + rou_adj < 0:  # ROU cannot go below zero; the rest goes to profit or loss
                gain += -(rou_mid + rou_adj)
                rou_adj = -rou_mid
            seg.rou_adj = rou_adj
            seg.gain_loss = gain
            seg.R0 = ZERO if ev == "termination" else rou_mid + rou_adj
            if ev == "impairment":
                _impair(seg, prev, comm, day_count)
            out.append(seg)
    return out


# ─── Monthly schedule ──────────────────────────────────────────────────────

COLUMNS = [
    "additions",
    "interest",
    "payments",
    "remeasurement",
    "derecognised",
    "rouAdditions",
    "depreciation",
    "rouAdjustment",
    "rouDerecognised",
    "provisionUnwind",
    "gainLoss",
    "penalty",
]
IMPAIRMENT = "impairment"  # a column of its own, only on the schedule of a lease whose asset was written down


def build_schedule(segs: list[Segment], day_count: str) -> list[dict[str, Any]]:
    if not segs:
        return []
    s0, last = segs[0], segs[-1]
    comm = s0.start
    final = add_days(last.start, 1) if last.event == "termination" else _max(last.end, last.dep_end)

    def prov_at(s: str) -> Decimal:
        return s0.restoration_pv * (ONE + s0.rate) ** tau(comm, _min(s, s0.end), day_count)

    cols = [*COLUMNS, IMPAIRMENT] if any(g.event == "impairment" for g in segs) else COLUMNS
    exact: list[dict[str, Any]] = []
    with localcontext(CTX):
        mk = month_key(comm)
        while f"{mk}-01" < final:
            nmk = next_month_key(mk)
            m_start, m_end = _max(f"{mk}-01", comm), _min(f"{nmk}-01", final)
            # a month runs from one month end to the next; commencement and the end of the lease are boundaries
            p_start: Point = (m_start, BOUNDARY if m_start == comm else MONTH_END)
            p_end: Point = (m_end, BOUNDARY if m_end == final else MONTH_END)
            row: dict[str, Any] = {c: ZERO for c in cols}
            row.update(month=mk, periodEnd=add_days(f"{nmk}-01", -1), segment=0, hasEvent=False)
            row["provisionUnwind"] = prov_at(m_end) - prov_at(m_start)
            if month_key(comm) == mk:
                row["additions"], row["rouAdditions"], row["gainLoss"] = s0.L0, s0.R0, s0.gain_loss
            for i, seg in enumerate(segs):
                seg_end = segs[i + 1].start if i + 1 < len(segs) else final
                if i > 0 and m_start <= seg.start < m_end:
                    row["hasEvent"] = True
                    row["remeasurement"] += seg.liab_adj
                    row["derecognised"] += seg.derec_liab
                    row["rouAdjustment"] += seg.rou_adj
                    row["rouDerecognised"] += seg.derec_rou
                    row["gainLoss"] += seg.gain_loss
                    row["penalty"] += seg.penalty
                    if seg.event == "impairment":
                        row[IMPAIRMENT] += seg.impairment
                # the asset's days: an impairment counts from the close of its day, so that day is the segment's before it
                d0 = _max(m_start, seg.dep_from or seg.start)
                d1 = _min(m_end, (segs[i + 1].dep_from or seg_end) if i + 1 < len(segs) else final)
                if d0 < d1:
                    row["depreciation"] += _rou_at(seg, d0, comm, day_count) - _rou_at(seg, d1, comm, day_count)
                a, b = max(p_start, (seg.start, seg.opens)), min(p_end, (seg_end, MONTH_END if i + 1 < len(segs) else BOUNDARY))
                if a >= b:
                    continue
                row["segment"] = i
                paid = sum((f.amount for f in seg.flows if a < pos(f) <= b), ZERO)
                row["payments"] += paid
                row["interest"] += (
                    _liability_at(seg, b, comm, day_count)
                    - _liability_at(seg, a, comm, day_count)
                    + paid
                )
            exact.append(row)
            mk = nmk

        # cumulative rounding per column; the closing balances are the rounded exact balances and
        # interest / depreciation absorb the cent so the roll-forward always ties and ends at 0.00
        cum = {c: ZERO for c in cols}
        L = R = ZERO
        exact_l = exact_r = ZERO
        out: list[dict[str, Any]] = []
        for e in exact:
            v: dict[str, Decimal] = {}
            for c in cols:
                prev = cum[c]
                cum[c] = prev + e[c]
                v[c] = r2(cum[c]) - r2(prev)
            exact_l += (
                e["additions"]
                + e["interest"]
                - e["payments"]
                + e["remeasurement"]
                - e["derecognised"]
            )
            exact_r += (
                e["rouAdditions"] - e["depreciation"] + e["rouAdjustment"] - e["rouDerecognised"] - e.get(IMPAIRMENT, ZERO)
            )
            liab_open, rou_open = L, R
            L, R = r2(exact_l), r2(exact_r)
            v["interest"] = (
                L
                - liab_open
                - v["additions"]
                + v["payments"]
                - v["remeasurement"]
                + v["derecognised"]
            )
            v["depreciation"] = (
                rou_open + v["rouAdditions"] + v["rouAdjustment"] - v["rouDerecognised"] - v.get(IMPAIRMENT, ZERO) - R
            )
            row_out = {
                "month": e["month"],
                "periodEnd": e["periodEnd"],
                "segment": e["segment"],
                "hasEvent": e["hasEvent"],
                "liabOpening": s2(liab_open),
                "liabClosing": s2(L),
                "rouOpening": s2(rou_open),
                "rouClosing": s2(R),
            }
            row_out.update({c: s2(v[c]) for c in cols})
            out.append(row_out)
        return out


def group_schedule(
    rows: list[dict[str, Any]], by: str, fy_start_month: int = 1
) -> list[dict[str, Any]]:
    if by == "month":
        return rows

    def key_of(m: str) -> str:
        y, mo = int(m[:4]), int(m[5:7])
        shifted = (mo - fy_start_month + 12) % 12
        fy = (y if mo >= fy_start_month else y - 1) + (0 if fy_start_month == 1 else 1)
        return f"FY{fy}" if by == "year" else f"FY{fy} Q{shifted // 3 + 1}"

    groups: dict[str, dict[str, Any]] = {}
    for r in rows:
        k = key_of(r["month"])
        g = groups.get(k)
        if g is None:
            groups[k] = {**r, "month": k}
            continue
        for c in (*COLUMNS, *((IMPAIRMENT,) if IMPAIRMENT in r else ())):
            g[c] = s2(D(g.get(c)) + D(r[c]))
        g["liabClosing"], g["rouClosing"], g["periodEnd"] = (
            r["liabClosing"],
            r["rouClosing"],
            r["periodEnd"],
        )
        g["hasEvent"] = g["hasEvent"] or r["hasEvent"]
    return list(groups.values())


# ─── Balances at a date ────────────────────────────────────────────────────


def _seg_at(segs: list[Segment], s: str) -> Segment:
    for g in reversed(segs):
        if g.start <= s:
            return g
    return segs[0]


def current_split(segs: list[Segment], as_of: str, day_count: str) -> dict[str, str]:
    """Current portion = L(d) − L(d + 12 months), assuming no future events."""
    if not segs:
        return {"current": "0.00", "nonCurrent": "0.00"}
    comm = segs[0].start
    s = add_days(as_of, 1)
    if s < comm:
        return {"current": "0.00", "nonCurrent": "0.00"}
    seg = _seg_at(segs, s)
    now = _liability_at(seg, month_end_at(s), comm, day_count)
    later = _liability_at(seg, month_end_at(add_months(s, 12)), comm, day_count)
    return {"current": s2(now - later), "nonCurrent": s2(later)}


def maturity(segs: list[Segment], as_of: str) -> list[str]:
    """Undiscounted remaining payments after as_of by bucket (IFRS 7)."""
    out = [ZERO, ZERO, ZERO, ZERO]
    if not segs:
        return [s2(x) for x in out]
    s = add_days(as_of, 1)
    for f in _seg_at(segs, s).flows:
        if pos(f) <= month_end_at(s):
            continue
        m = months_between(s, f.at)
        i = 0 if m <= 12 else 1 if m <= 24 else 2 if m <= 60 else 3
        out[i] += f.amount
    return [s2(x) for x in out]


# ─── Journals ──────────────────────────────────────────────────────────────


def _pair(out: list[dict[str, Any]], base: dict[str, Any], dr: str, cr: str, amt: Decimal) -> None:
    if amt == 0:
        return
    d, c = (dr, cr) if amt > 0 else (cr, dr)
    v = s2(abs(amt))
    out.append({**base, "account": d, "debit": v, "credit": "0.00"})
    out.append({**base, "account": c, "debit": "0.00", "credit": v})


def sublet_by_month(rows: list[dict[str, Any]], segs: list[Segment]) -> dict[str, Decimal]:
    """The right-of-use asset passed on to finance subleases each month, to the cent of the schedule: all of the
    month's derecognition when only subleases start in it, else their own share rounded."""
    out: dict[str, Decimal] = {}
    for r in rows:
        if not r["hasEvent"]:
            continue
        here = [s for s in segs[1:] if month_key(s.start) == r["month"]]
        mine = sum((s.derec_rou for s in here if s.event == "sublease"), ZERO)
        if mine:
            back = r2(-sum((s.derec_rou for s in here if s.event == "sublease_end"), ZERO))
            out[r["month"]] = D(r["rouDerecognised"]) + back if all(s.event in ASSET_EVENTS for s in here) else r2(mine)
    return out


def returned_by_month(rows: list[dict[str, Any]], segs: list[Segment]) -> dict[str, Decimal]:
    """The right-of-use asset that came back each month because a finance sublease ended early, to the cent of the
    schedule (its derecognition is negative there)."""
    out: dict[str, Decimal] = {}
    for r in rows:
        if not r["hasEvent"]:
            continue
        here = [s for s in segs[1:] if month_key(s.start) == r["month"]]
        mine = -sum((s.derec_rou for s in here if s.event == "sublease_end"), ZERO)
        if mine:
            out[r["month"]] = -D(r["rouDerecognised"]) if all(s.event in ("sublease_end", "impairment") for s in here) else r2(mine)
    return out


def build_journals(rows: list[dict[str, Any]], segs: list[Segment]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    s0 = segs[0]
    sublet, returned = sublet_by_month(rows, segs), returned_by_month(rows, segs)
    for r in rows:

        def base(kind: str, memo: str, r: dict[str, Any] = r) -> dict[str, Any]:
            return {"month": r["month"], "date": r["periodEnd"], "kind": kind, "memo": memo}

        if s0.slb is not None and not s0.moved and r["month"] == month_key(s0.start):
            from komputy_workers.leases.domain import slb

            for acc, dr, cr in slb.initial_lines(s0.slb, s0.start, D(r["additions"]), D(r["rouAdditions"]), s0.prepaid, s0.idc, s0.restoration_pv):
                if dr or cr:
                    j = {**base("initial", "Sale and leaseback: initial recognition"), "account": acc, "debit": s2(dr), "credit": s2(cr)}
                    if acc == "slb_asset" and cr and s0.slb.carrying_functional is not None:  # a lease in another currency
                        j["functional"] = s2(-r2(s0.slb.carrying_functional))
                    if s0.slb.carrying_rate is not None:  # the sale is translated at the rate on its date (IAS 21.21)
                        j["spot"] = str(s0.slb.carrying_rate)
                    out.append(j)
        elif D(r["additions"]) > 0 or D(r["rouAdditions"]) > 0:
            lines = [
                ["rou_cost", D(r["rouAdditions"]), ZERO],
                ["incentive_receivable", r2(s0.incentives), ZERO],
                ["lease_liability", ZERO, D(r["additions"])],
                ["cash_payable", ZERO, r2(s0.prepaid)],
                ["idc_clearing", ZERO, r2(s0.idc)],
                ["restoration_provision", ZERO, r2(s0.restoration_pv)],
            ]
            if s0.deferred:  # a leaseback that was expensed until now: what was still deferred goes into the asset
                lines.append(["slb_deferred_gain", s0.deferred, ZERO] if s0.deferred > 0 else ["slb_deferred_loss", ZERO, -s0.deferred])
            if s0.gain_loss:
                lines.append(["modification_gain_loss", ZERO, r2(s0.gain_loss)])
            # absorb any rounding cent in the provision line so the entry always balances
            lines[5][2] += sum((x[1] - x[2] for x in lines), ZERO)
            for acc, dr, cr in lines:
                if dr == 0 and cr == 0:
                    continue
                if cr < 0:  # an expensed lease moved here with rent used but not yet paid: what was owed for it goes
                    dr, cr = -cr, ZERO
                out.append(
                    {
                        **base("initial", "Put on the balance sheet (IFRS 16.7)" if s0.moved else "Initial recognition"),
                        "account": acc,
                        "debit": s2(dr),
                        "credit": s2(cr),
                    }
                )
        _pair(
            out,
            base("interest", "Interest accrual"),
            "interest_expense",
            "lease_liability",
            D(r["interest"]),
        )
        _pair(
            out,
            base("payment", "Lease payments"),
            "lease_liability",
            "cash_payable",
            D(r["payments"]),
        )
        if s0.slb is not None:
            from komputy_workers.leases.domain import slb

            out += slb.financing_journals(r)
        _pair(
            out,
            base("depreciation", "ROU depreciation"),
            "depreciation_expense",
            "rou_accdep",
            D(r["depreciation"]),
        )
        if D(r.get(IMPAIRMENT)):
            written = D(r[IMPAIRMENT])
            lines_: list[dict[str, Any]] = []
            _pair(lines_, base("impairment", "Leased asset written down (impairment)" if written > 0 else "Earlier impairment taken back"),
                  "impairment_loss", "rou_accdep", written)
            here = [g for g in segs[1:] if g.event == "impairment" and month_key(g.start) == r["month"]]
            if here and all(g.impairment_functional is not None for g in here):  # measured in the functional currency
                fn = sum((g.impairment_functional or ZERO for g in here), ZERO)
                for j in lines_:
                    j["functional"] = s2(fn if j["account"] == "impairment_loss" else -fn)
            out += lines_
        _pair(
            out,
            base("unwind", "Restoration provision unwinding"),
            "interest_expense",
            "restoration_provision",
            D(r["provisionUnwind"]),
        )
        if r["hasEvent"]:
            # shortcut: derecognises ROU net against cost (no AD split); split it when the ERP needs gross movements.
            dl, dr_, pen = D(r["derecognised"]), D(r["rouDerecognised"]), D(r["penalty"])
            sub, back = sublet.get(r["month"], ZERO), returned.get(r["month"], ZERO)
            dr_ += back
            _pair(out, base("sublease_end", "Finance sublease ended early: the space comes back"), "rou_cost", "sublease_receivable", back)
            if dl or dr_ or pen:
                gain = dl - (dr_ - sub) - pen
                for acc, x, y in [
                    ("lease_liability", dl, ZERO),
                    ("rou_cost", ZERO, dr_),
                    ("cash_payable", ZERO, pen),
                    ("sublease_gain_loss", sub, ZERO),
                    (
                        "modification_gain_loss",
                        -gain if gain < 0 else ZERO,
                        gain if gain > 0 else ZERO,
                    ),
                ]:
                    if x or y:
                        out.append(
                            {
                                **base("derecognition", "Partial / full derecognition"),
                                "account": acc,
                                "debit": s2(x),
                                "credit": s2(y),
                            }
                        )
            ra = D(r["rouAdjustment"])
            _pair(out, base("remeasurement", "Remeasurement"), "rou_cost", "lease_liability", ra)
            # liability reduced by more than the ROU could absorb → excess to profit or loss
            _pair(
                out,
                base("remeasurement", "Remeasurement"),
                "modification_gain_loss",
                "lease_liability",
                D(r["remeasurement"]) - ra,
            )
    return out


def exempt_expense(t: dict[str, Any], flows: list[Flow] | None = None) -> list[dict[str, Any]]:
    """Short-term / low-value leases: straight-line expense, no balance sheet. `flows` replaces the contract's payments
    (an exempt leaseback: the rent less the part that repays the buyer's financing)."""
    flows = build_cash_flows(t) if flows is None else flows
    total = sum((f.amount for f in flows), ZERO)
    start, end = t["commencementDate"], add_days(t["endDate"], 1)
    days = days_between(start, end)
    out: list[dict[str, Any]] = []
    if days <= 0 or total == 0:
        return out
    cum = ZERO
    mk = month_key(start)
    with localcontext(CTX):
        while f"{mk}-01" < end:
            nmk = next_month_key(mk)
            a, b = _max(f"{mk}-01", start), _min(f"{nmk}-01", end)
            prev = cum
            cum = cum + total * days_between(a, b) / days
            base = {
                "month": mk,
                "date": add_days(f"{nmk}-01", -1),
                "kind": "expense",
                "memo": "Straight line lease expense",
            }
            _pair(out, base, "lease_expense", "cash_payable", r2(cum) - r2(prev))
            mk = nmk
    return out


def contract_flows(segs: list[dict[str, Any]]) -> list[Flow]:
    """What a lease pays under its contract, after its changes, on the balance sheet or expensed. The last terms already carry the earlier rents (amountSteps); a
    lease that ended early pays what fell due before the day it ended, and the penalty for leaving. `since` on the first input: only
    what is due from that day, the part of the contract that is a new agreement (IFRS for SMEs 20.8)."""
    last, since = segs[-1], segs[0].get("since") or ""
    flows = build_cash_flows(last["terms"])
    if last.get("event") == "termination":
        flows = [f for f in flows if f.date < last["start"]]
        penalty = D(last.get("terminationPenalty"))
        if penalty:
            flows.append(Flow(last["start"], last["start"], penalty, "fixed", True))
    return [f for f in flows if f.date >= since]


def payments_due(segs: list[dict[str, Any]], start: str, days: int = 30) -> list[Flow]:
    """The contract's payments dated from `start` for `days` days, on any lease: on the balance sheet or expensed."""
    end = add_days(start, days)
    return [f for f in contract_flows(segs) if start <= f.date < end and f.amount > 0]


def exempt_walk(segs: list[dict[str, Any]], until: str | None = None, total: Decimal | None = None) -> tuple[list[tuple[str, str, Decimal]], Decimal]:
    """(month, memo, cumulative expense after it) for an expensed lease and its changes, and the expense to `until`.

    A change to a short-term lease makes it a new lease from that date (IFRS 16.7), so what is already expensed stays
    and the rest of the payments, as changed, is spread evenly over the term that is left. With `asPaid` on the first
    input the expense is each month's rent as it falls due (IFRS for SMEs 20.15(b)). "financing" on an input is the part of
    the contract's payments that repays the buyer in a sale and leaseback. `total` spreads a fixed amount the same way,
    instead of the rent (the gain such a leaseback defers)."""
    segs = [s for s in segs if s.get("event") not in ASSET_EVENTS]  # a sublease leaves the head lease's rent as it was
    out: list[tuple[str, str, Decimal]] = []
    cum = ZERO
    if segs and segs[0].get("asPaid"):
        due: dict[str, Decimal] = {}
        for f in contract_flows(segs):
            if until is None or f.date < until:
                due[f.date[:7]] = due.get(f.date[:7], ZERO) + f.amount
        for mk in sorted(due):
            cum += due[mk]
            out.append((mk, "Operating lease payment (IFRS for SMEs 20.15(b))", cum))
        return out, cum
    with localcontext(CTX):
        for i, s in enumerate(segs):
            start = s["start"]
            if until is not None and start >= until:
                break
            left = (total if total is not None else sum((f.amount for f in contract_flows(segs[: i + 1])), ZERO) - D(s.get("financing"))) - cum
            if s.get("event") == "termination":
                cum += left
                out.append((month_key(start), "Lease ended early: rent paid or owed for the days not used, and any penalty", cum))
                break
            end = add_days(s["terms"]["endDate"], 1)
            days = days_between(start, end)
            stop = _min(end, segs[i + 1]["start"]) if i + 1 < len(segs) else end
            if until is not None:
                stop = _min(stop, until)
            if days <= 0:
                continue
            base, mk = cum, month_key(start)
            while f"{mk}-01" < stop:
                nmk = next_month_key(mk)
                cum = base + left * days_between(start, _min(f"{nmk}-01", stop)) / days
                out.append((mk, "Straight line lease expense", cum))
                mk = nmk
    return out, cum


def exempt_chain_expense(segs: list[dict[str, Any]], until: str | None = None) -> list[dict[str, Any]]:
    """The journals of an expensed lease with its changes (see exempt_walk), up to `until`; one without changes is
    exempt_expense."""
    if len(segs) == 1 and until is None and not any(segs[0].get(k) for k in ("asPaid", "since", "financing")):
        return exempt_expense(segs[0]["terms"])
    out: list[dict[str, Any]] = []
    prev = ZERO
    for mk, memo, cum in exempt_walk(segs, until)[0]:
        base = {"month": mk, "date": add_days(f"{next_month_key(mk)}-01", -1), "kind": "expense", "memo": memo}
        _pair(out, base, "lease_expense", "cash_payable", r2(cum) - r2(prev))
        prev = cum
    return out


def put_on_balance(inputs: list[dict[str, Any]], day_count: str = "periodic") -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """An expensed lease that stops qualifying: (the inputs while it was expensed, the inputs from then on).

    It is a new lease from that date (IFRS 16.7), recognised at the present value of the payments still to be made (26).
    The asset is that liability plus the rent paid so far that isn't expensed yet (24(b)), or less the rent expensed but
    not paid yet. What is already expensed stays. Costs, incentives and prepayments from the first start belonged to the
    expensed lease. A sublease that makes a low-value lease stop qualifying (B7) starts the same day, on the new asset.
    A sale and leaseback brings what is still deferred of the gain on the rights kept, and the buyer's financing goes on."""
    k = next((i for i, x in enumerate(inputs) if x.get("capitalised")), None)
    if not k:
        return [], inputs
    past, here, carried = inputs[:k], inputs[k], {}
    if (here["terms"].get("saleLeaseback") or {}).get("isSale"):
        from komputy_workers.leases.domain import slb

        sale, segs = slb.followed(inputs[: k + 1], day_count)
        past = segs[:k]
        carried = {"slb": sale, "deferred": slb.deferred_left(sale, past, here["start"])}
    done = r2(exempt_walk(past, here["start"])[1])
    terms = {**here["terms"], "prepaidBeforeCommencement": str(-done), "initialDirectCosts": "0", "incentivesReceived": "0"}
    out = [{**here, "event": "initial", "terms": terms, "moved": True, "scopeDecrease": None, **carried}]
    if here["event"] == "sublease":
        out[0]["terms"] = {**terms, "subleases": here["terms"]["subleases"][:-1]}
        out.append({**here, "capitalised": False})
    return past, [*out, *inputs[k + 1 :]]


def paid_at_start(inputs: list[dict[str, Any]], day_count: str = "periodic") -> dict[str, Decimal]:
    """Lease payments made on or before the start date, by month. They are in the right-of-use asset (IFRS 16.24(b)) and
    never in the liability, so the schedule's payments leave them out; the total cash outflow (53(g)) needs them. Rent
    entered as paid before the start has no date, so it counts in the month the lease starts. For an expensed lease put on
    the balance sheet, only what is due that day: earlier rent was a payment of the expensed lease."""
    inputs = put_on_balance(inputs, day_count)[1]
    out: dict[str, Decimal] = {}
    if not inputs:
        return out
    first = build_segments(inputs[:1], day_count)[0]  # its flows are without the part that repays a buyer's financing
    for f in first.flows:
        if f.amount and f.at <= first.start and (not first.moved or f.date >= first.start):
            out[f.date[:7]] = out.get(f.date[:7], ZERO) + f.amount
    before = ZERO if first.moved else D(first.terms.get("prepaidBeforeCommencement"))
    if before:
        out[month_key(first.start)] = out.get(month_key(first.start), ZERO) + before
    return out


def expensed_rows(start: str, rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """The months a lease was expensed, before it went onto the balance sheet: nothing on it."""
    out: list[dict[str, Any]] = []
    mk = month_key(start)
    while rows and mk < rows[0]["month"]:
        nmk = next_month_key(mk)
        zero = dict.fromkeys(("liabOpening", "liabClosing", "rouOpening", "rouClosing", *COLUMNS), "0.00")
        out.append({"month": mk, "periodEnd": add_days(f"{nmk}-01", -1), "segment": 0, "hasEvent": False, **zero})
        mk = nmk
    return out


def exempt_impact(before: list[dict[str, Any]], after: list[dict[str, Any]], deferred: Decimal = ZERO) -> dict[str, str]:
    """What a change does to the expense still to come, for the form: the total from its date, before and after it.
    `deferred` is what a sale and leaseback still has to release against it."""
    eff = after[-1]["start"]
    done = exempt_walk(before, eff)[1] + deferred
    total = [sum((f.amount for f in contract_flows(x)), ZERO) - D(x[-1].get("financing")) for x in (before, after)]
    return {"before": s2(r2(total[0] - done)), "after": s2(r2(total[1] - done)), "endDate": eff if after[-1].get("event") == "termination" else after[-1]["terms"]["endDate"]}


# ─── Integrity checks ──────────────────────────────────────────────────────


def integrity_checks(
    rows: list[dict[str, Any]], journals: list[dict[str, Any]], segs: list[Segment]
) -> list[dict[str, Any]]:
    last = rows[-1] if rows else None

    def total(k: str) -> Decimal:
        return sum((D(r[k]) for r in rows), ZERO)

    dr = sum((D(j["debit"]) for j in journals), ZERO)
    cr = sum((D(j["credit"]) for j in journals), ZERO)
    terminated = bool(segs) and segs[-1].event == "termination"
    liab_in = total("additions") + total("interest") + total("remeasurement")
    liab_out = total("payments") + total("derecognised")
    rou_in = total("rouAdditions") + total("rouAdjustment")
    rou_out = total("depreciation") + total("rouDerecognised") + sum((D(r.get(IMPAIRMENT)) for r in rows), ZERO)
    tol = Decimal("0.005")
    extra = []
    if rows and "subleaseNetInvestment" in rows[-1]:
        extra.append({
            "id": "sublease-zero",
            "label": "Subleases: the net investment is repaid and accrued rent is settled by the end",
            "ok": terminated or (D(rows[-1]["subleaseNetInvestment"]) == 0 and D(rows[-1]["subleaseAccrued"]) == 0),
            "expected": "0.00",
            "actual": rows[-1]["subleaseNetInvestment"],
        })
    if segs and segs[0].slb is not None:
        fin_in = total("slbAdditions") + total("slbInterest")
        fin_out = total("slbPayments") + sum((D(r.get("slbReleased")) for r in rows), ZERO)
        extra.append({
            "id": "slb-zero",
            "label": "Sale and leaseback financing is repaid by the end",
            "ok": bool(last) and D(last["slbClosing"]) == 0 and abs(fin_in - fin_out) <= tol,
            "expected": "0.00",
            "actual": last["slbClosing"] if last else "-",
        })
    return [
        *extra,
        {
            "id": "liab-zero",
            "label": "Liability derecognised on termination"
            if terminated
            else "Liability runs off to zero at lease end",
            "ok": bool(last) and D(last["liabClosing"]) == 0,
            "expected": "0.00",
            "actual": last["liabClosing"] if last else "-",
        },
        {
            "id": "liab-roll",
            "label": "Additions + interest + remeasurements = payments + derecognitions",
            "ok": abs(liab_in - liab_out) <= tol or (bool(last) and D(last["liabClosing"]) != 0),
            "expected": s2(liab_out),
            "actual": s2(liab_in),
        },
        {
            "id": "rou-zero",
            "label": "ROU asset fully depreciated / derecognised",
            "ok": bool(last) and D(last["rouClosing"]) == 0,
            "expected": "0.00",
            "actual": last["rouClosing"] if last else "-",
        },
        {
            "id": "rou-roll",
            "label": "ROU additions + adjustments = depreciation + derecognitions",
            "ok": abs(rou_in - rou_out) <= tol,
            "expected": s2(rou_out),
            "actual": s2(rou_in),
        },
        {
            "id": "balanced",
            "label": "Journals balance (debits = credits)",
            "ok": dr == cr,
            "expected": s2(dr),
            "actual": s2(cr),
        },
    ]


@dataclass
class Computation:
    segments: list[Segment]
    rows: list[dict[str, Any]]
    journals: list[dict[str, Any]]
    checks: list[dict[str, Any]]
    flows: list[Flow]

    @property
    def ok(self) -> bool:
        return all(c["ok"] for c in self.checks)

    def to_json(self) -> dict[str, Any]:
        return {
            "segments": [s.to_json() for s in self.segments],
            "rows": self.rows,
            "journals": self.journals,
            "checks": self.checks,
            "flows": [f.to_json() for f in self.flows],
            "engineVersion": ENGINE_VERSION,
        }


def compute(inputs: list[dict[str, Any]], day_count: str = "periodic") -> Computation:
    past, inputs = put_on_balance(inputs, day_count)
    segs = build_segments(inputs, day_count)
    rows = build_schedule(segs, day_count)
    s0, sold = segs[0] if segs else None, []
    if past:
        rows = [*expensed_rows(past[0]["start"], rows), *rows]
    if s0 is not None and s0.slb is not None and rows:
        from komputy_workers.leases.domain import slb

        if past:
            sold = slb.expensed_journals(s0.slb, past, inputs[0]["start"])
            gain = sum((D(j["credit"]) - D(j["debit"]) for j in sold if j["account"] == "slb_gain"), ZERO)
        else:
            lines = slb.initial_lines(s0.slb, s0.start, D(rows[0]["additions"]), D(rows[0]["rouAdditions"]), s0.prepaid, s0.idc, s0.restoration_pv)
            gain = lines[-1][2] - lines[-1][1]
        slb.schedule(s0.slb, rows, gain)
    journals = build_journals(rows, segs)
    if past:
        journals = [*(sold or exempt_chain_expense(past, inputs[0]["start"])), *journals]
    if segs and segs[-1].terms.get("subleases"):
        from komputy_workers.leases.domain import sublease

        sublease.extend(rows, journals, segs[-1].terms, segs[0].start, day_count, sublet_by_month(rows, segs), returned_by_month(rows, segs))
    if s0 is not None and s0.slb is not None and not s0.slb.is_sale:
        from komputy_workers.leases.domain import slb

        slb.sell_at_end(segs, rows, journals)  # ended early with the buyer keeping the asset
    checks = integrity_checks(rows, journals, segs)
    flows = build_cash_flows(segs[-1].terms) if segs else []
    return Computation(segs, rows, journals, checks, flows)
