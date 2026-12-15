"""Ending a sublease early (IFRS 16.80(a), 87): a finance sublease's net investment becomes the right-of-use asset that
comes back; an operating one's income stops and what is accrued or received ahead goes to income."""

import copy
import datetime
from decimal import Decimal
from types import SimpleNamespace

import pytest

from komputy_workers.leases import fx
from komputy_workers.leases.disclosures import sublease_future
from komputy_workers.leases.domain import sublease
from komputy_workers.leases.domain.engine import compute, exempt_chain_expense
from komputy_workers.leases.events import event_version

HEAD = {
    "commencementDate": "2026-01-01", "endDate": "2030-12-31",
    "paymentRule": {"amount": "10000", "frequency": "monthly", "timing": "arrears"},
}
RATE = "0.08"
D = Decimal


def chain(end: str | None, *, sub_end="2030-12-31", timing="arrears", fee="0", share="1", rise="0", then_leave=False) -> list[dict]:
    sub = {"sublessee": "Tenant Ltd", "endDate": sub_end, "amount": "11000", "frequency": "monthly", "timing": timing, "share": share, "escalationPct": rise}
    rec = sublease.record(sub, "2027-01-01", HEAD, RATE, D(75))
    frac = sublease.rou_fraction(rec, [])
    t1 = {**copy.deepcopy(HEAD), "subleases": [rec]}
    out = [
        {"start": HEAD["commencementDate"], "terms": HEAD, "rate": RATE, "event": "initial"},
        {"start": "2027-01-01", "terms": t1, "rate": RATE, "event": "sublease", "scopeDecrease": str(frac) if frac is not None else None},
    ]
    if end:
        t2 = {**copy.deepcopy(HEAD), "subleases": [{**rec, "ended": end, "endFee": fee}]}
        out.append({"start": end, "terms": t2, "rate": RATE, "event": "sublease_end"})
        if then_leave:
            out.append({"start": end, "terms": t2, "rate": RATE, "event": "termination", "terminationPenalty": "0"})
    return out


def row(rows, m):
    return next(r for r in rows if r["month"] == m)


def total(rows, col):
    return sum((D(r[col]) for r in rows), D(0))


def net(journals, month=None):
    out: dict[str, D] = {}
    for j in journals:
        if month in (None, j["month"]):
            out[j["account"]] = out.get(j["account"], D(0)) + D(j["debit"]) - D(j["credit"])
    return out


def balanced(journals):
    for m in {j["month"] for j in journals}:
        assert sum(net(journals, m).values()) == 0, m
        for kind in {j["kind"] for j in journals}:
            here = [j for j in journals if j["month"] == m and j["kind"] == kind]
            assert sum(net(here).values(), D(0)) == 0, (m, kind)


@pytest.mark.parametrize("timing", ["advance", "arrears"])
@pytest.mark.parametrize("end", ["2028-07-01", "2028-07-15", "2028-07-31", "2027-01-20"])
def test_a_finance_sublease_that_ends_early_gives_the_asset_back_at_the_net_investment(end, timing):
    kept, c = compute(chain(None, timing=timing)), compute(chain(end, timing=timing))
    assert c.ok, [k for k in c.checks if not k["ok"]]
    balanced(c.journals)
    month = end[:7]
    # nothing before the end changes, and the head lease's liability never does
    assert [r for r in c.rows if r["month"] < month] == [r for r in kept.rows if r["month"] < month]
    assert [r["liabClosing"] for r in c.rows] == [r["liabClosing"] for r in kept.rows]

    m = row(c.rows, month)
    # rent due before that day was received, rent due on it was not: checked independently, at the head lease's rate
    rec = c.segments[1].terms["subleases"][0]
    left = sum(1 for f in sublease.receipts(sublease.Sublease.of(rec)) if f.at > end or (f.at == end and timing == "advance"))
    got = 48 - left
    assert total(c.rows, "subleaseFinanceReceipts") == got * 11000
    assert m["subleaseNetInvestment"] == "0.00" and D(m["subleaseReturned"]) > 0
    assert total(c.rows, "subleaseAdditions") + total(c.rows, "subleaseFinanceIncome") == total(c.rows, "subleaseFinanceReceipts") + total(c.rows, "subleaseReturned")
    # it becomes the right-of-use asset, depreciated over what is left of the head lease
    back = D(m["subleaseReturned"])
    cent = D("0.01") if month == "2027-01" else D(0)  # it started and ended within one month: the schedule rounds the two together
    assert abs(total([r for r in c.rows if r["month"] >= month], "depreciation") - back) <= cent
    assert c.rows[-1]["rouClosing"] == "0.00"
    js = [j for j in c.journals if j["kind"] == "sublease_end"]
    assert net(js) == {"rou_cost": back, "sublease_receivable": -back}
    # no gain or loss without a payment on leaving beyond the one made when the sublease started
    assert abs(total(c.rows, "subleaseGain") - total(kept.rows, "subleaseGain")) <= cent and D(m["gainLoss"]) == 0


def test_the_net_investment_that_comes_back_matches_a_hand_calculation():
    c = compute(chain("2028-07-01"))
    i = D("1.08") ** (D(1) / 12) - 1
    ni = D(11000) * (1 - (1 + i) ** -30) / i  # 30 monthly rents in arrears left, July 2028 to December 2030
    assert abs(D(row(c.rows, "2028-07")["subleaseReturned"]) - ni) < D("0.02")


@pytest.mark.parametrize("fee", ["5000", "-3000"])
def test_what_is_paid_on_leaving_a_finance_sublease_is_a_gain_or_a_loss(fee):
    c, free = compute(chain("2028-07-15", fee=fee)), compute(chain("2028-07-15"))
    assert c.ok
    balanced(c.journals)
    assert total(c.rows, "subleaseGain") - total(free.rows, "subleaseGain") == D(fee)
    assert net(c.journals)["sublease_cash"] - net(free.journals)["sublease_cash"] == D(fee)
    assert [r["rouClosing"] for r in c.rows] == [r["rouClosing"] for r in free.rows]


@pytest.mark.parametrize("timing", ["advance", "arrears"])
@pytest.mark.parametrize("end", ["2027-12-01", "2027-12-10"])
@pytest.mark.parametrize("fee", ["0", "2500"])
def test_an_operating_sublease_stops_and_its_accrual_clears(end, timing, fee):
    kw = {"sub_end": "2028-12-31", "timing": timing, "rise": "10"}
    kept, c = compute(chain(None, **kw)), compute(chain(end, fee=fee, **kw))
    assert c.segments[1].terms["subleases"][0]["classification"] == "operating"
    assert c.ok, [k for k in c.checks if not k["ok"]]
    balanced(c.journals)
    assert [r for r in c.rows if r["month"] < "2027-12"] == [r for r in kept.rows if r["month"] < "2027-12"]
    # the asset never left, so it doesn't move
    assert [r["rouClosing"] for r in c.rows] == [r["rouClosing"] for r in kept.rows]
    # in the end income is exactly the cash received
    received = {"advance": 11 if end.endswith("01") else 12, "arrears": 11}[timing] * 11000 + D(fee)
    assert total(c.rows, "subleaseIncome") == total(c.rows, "subleaseOperatingReceipts") == received
    assert row(c.rows, "2027-12")["subleaseAccrued"] == "0.00"
    assert total([r for r in c.rows if r["month"] > "2027-12"], "subleaseIncome") == 0


def test_part_of_the_space_comes_back_beside_the_part_never_sublet():
    c, kept = compute(chain("2028-07-01", share="0.4")), compute(chain(None, share="0.4"))
    assert c.ok
    balanced(c.journals)
    m, k = row(c.rows, "2028-06"), row(c.rows, "2028-07")
    assert D(k["rouClosing"]) == D(m["rouClosing"]) + D(k["subleaseReturned"]) - D(k["depreciation"])
    assert D(k["depreciation"]) > D(row(kept.rows, "2028-07")["depreciation"])


@pytest.mark.parametrize("end", ["2028-07-01", "2028-07-15"])
def test_the_whole_lease_can_end_on_the_day_the_sublease_does(end):
    c = compute(chain(end, then_leave=True))
    assert c.ok, [k for k in c.checks if not k["ok"]]
    balanced(c.journals)
    n = net(c.journals)
    for acc in ("lease_liability", "sublease_receivable"):
        assert n[acc] == 0, acc
    assert n["rou_cost"] + n["rou_accdep"] == 0
    assert c.rows[-1]["liabClosing"] == c.rows[-1]["rouClosing"] == "0.00"


def test_in_another_currency_the_receivable_and_the_asset_both_run_off():
    c = compute(chain("2028-07-15", fee="5000"))
    rates = {}
    for i, r in enumerate(c.rows):
        rates[r["month"]] = (D("1300") + 7 * i, D("1297") + 7 * i)
    last = c.rows[-1]["month"]
    js = fx.translate(c.journals, rates, last, "USD")
    balanced(js)
    n = net(js)
    assert n["sublease_receivable"] == 0 and abs(n["rou_cost"] + n["rou_accdep"]) <= D("0.05")
    rows = fx.rows_from(js, c.rows, last, rates[last][0])
    moved = sum((D(r["subleaseAdditions"]) + D(r["subleaseFinanceIncome"]) - D(r["subleaseFinanceReceipts"]) - D(r["subleaseReturned"]) + D(r["subleaseFxDiff"]) for r in rows), D(0))
    assert moved == 0
    july = row(rows, "2028-07")
    assert D(july["subleaseReturned"]) > 0 and D(july["rouDerecognised"]) == -D(july["subleaseReturned"])
    assert D(july["subleaseEndFee"]) == D(july["subleaseGain"])


def test_a_short_term_head_lease():
    head = {"commencementDate": "2027-01-01", "endDate": "2027-10-31", "paymentRule": {"amount": "1000", "frequency": "monthly", "timing": "advance"}}
    rec = sublease.record({"sublessee": "Cafe", "endDate": "2027-10-31", "amount": "600", "frequency": "quarterly", "timing": "advance"}, "2027-02-01", head, RATE, D(75), True)
    terms = {**head, "subleases": [{**rec, "ended": "2027-06-15", "endFee": "-200"}]}
    rows, js = sublease.exempt_books(terms)
    balanced(js)
    assert total(rows, "subleaseIncome") == total(rows, "subleaseOperatingReceipts") == 1000  # 600 on 1 Feb and 1 May, 200 given back
    assert row(rows, "2027-06")["subleaseAccrued"] == "0.00"
    # the head lease's expense doesn't notice
    first = {"start": "2027-01-01", "terms": head, "rate": None, "event": "initial"}
    assert exempt_chain_expense([first, {"start": "2027-06-15", "terms": terms, "rate": None, "event": "sublease_end"}]) == exempt_chain_expense([first])


def test_nothing_is_still_to_come_in_the_notes_once_it_ended():
    c = compute(chain("2028-07-15"))
    subs = c.segments[-1].terms["subleases"]
    assert all(v == 0 for x in sublease_future(c.rows, subs, HEAD["commencementDate"], "periodic", "2028-07") for v in x[1:])


# ─── The form ──────────────────────────────────────────────────────────────


def versions(end=None, sub_end="2030-12-31"):
    out = []
    for n, x in enumerate(chain(end, sub_end=sub_end), 1):

        out.append(SimpleNamespace(n=n, event=x["event"], effective_date=datetime.date.fromisoformat(x["start"]), terms=x["terms"], rate={}, assessment={}, scope_decrease=None, termination_penalty=None, status="approved"))
    return out


def test_ending_one_then_leaving_the_lease():
    vs = versions()
    _, e = event_version(vs, {"event": "termination", "effectiveDate": "2028-07-15"})
    assert "End early" in e["effectiveDate"]
    v, e = event_version(vs, {"event": "sublease_end", "effectiveDate": "2028-07-15", "subleaseEnd": {"index": 0, "fee": "5000"}})
    assert not e and v.terms["subleases"][0]["ended"] == "2028-07-15" and v.terms["subleases"][0]["endFee"] == "5000"
    assert "ended" not in vs[-1].terms["subleases"][0]  # the approved version is not touched
    v.status = "approved"
    vs.append(v)
    for ev in ({"event": "termination", "effectiveDate": "2028-07-15"}, {"event": "term", "effectiveDate": "2028-08-01", "newEndDate": "2029-12-31"}):
        assert "effectiveDate" not in event_version(vs, ev)[1] and "endDate" not in event_version(vs, ev)[1], ev


@pytest.mark.parametrize(("eff", "x", "field"), [
    ("2028-07-15", {"index": 3}, "event"), ("2028-07-15", {}, "event"), ("2027-01-01", {"index": 0}, "effectiveDate"),
    ("2031-01-01", {"index": 0}, "effectiveDate"), ("2028-07-15", {"index": 0, "fee": "a lot"}, "endFee"),
])
def test_refusals(eff, x, field):
    v, e = event_version(versions(), {"event": "sublease_end", "effectiveDate": eff, "subleaseEnd": x})
    assert v is None and field in e, e


def test_it_ends_only_once_and_its_share_can_be_sublet_again():
    vs = versions("2028-07-15")
    _, e = event_version(vs, {"event": "sublease_end", "effectiveDate": "2028-09-01", "subleaseEnd": {"index": 0}})
    assert "already ended" in e["event"]
    again = {"sublessee": "Next Ltd", "endDate": "2030-12-31", "amount": "12000", "frequency": "monthly", "timing": "arrears", "share": "1"}
    subs = vs[-1].terms["subleases"]
    assert not sublease.errors(again, "2028-07-15", HEAD, subs)
    assert sublease.errors(again, "2028-07-01", HEAD, subs)["share"]
    assert sublease.rou_fraction(sublease.record(again, "2028-08-01", HEAD, RATE, D(75)), subs) == 1
