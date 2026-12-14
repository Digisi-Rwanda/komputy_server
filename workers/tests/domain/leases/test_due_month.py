"""A payment belongs to the month it is due. Rent in advance due on 1 December is paid in December and still owed in
November's closing liability; rent in arrears for November (due at the end of 30 November) is paid in November. The two
share an instant (1 December 00:00), which is why the engine places a month end between them (engine.pos)."""

import copy
from collections import defaultdict
from decimal import Decimal

import pytest

from komputy_workers.leases.domain import sublease
from komputy_workers.leases.domain.dates import add_days, add_months
from komputy_workers.leases.domain.engine import build_cash_flows, compute

D = Decimal


def terms(start: str, months: int, amount: str, freq: str, timing: str) -> dict:
    return {
        "commencementDate": start, "endDate": add_days(add_months(start, months), -1), "manualLines": [],
        "nonLeasePerPayment": "0", "separateNonLease": True, "prepaidBeforeCommencement": "0", "initialDirectCosts": "0",
        "incentivesReceived": "0", "restorationEstimate": "0",
        "paymentRule": {"amount": amount, "frequency": freq, "timing": timing, "rentFreeMonths": 0, "escalation": {"type": "none"}},
    }


def run(t: dict, rate: str = "0.06"):
    c = compute([{"start": t["commencementDate"], "terms": t, "rate": rate, "event": "initial"}], "periodic")
    assert c.ok, [k for k in c.checks if not k["ok"]]
    return c


def row(c, m):
    return next(r for r in c.rows if r["month"] == m)


def test_rent_in_advance_is_paid_in_the_month_it_is_due():
    c = run(terms("2027-01-01", 12, "1000", "monthly", "advance"))
    pays = {r["month"]: r["payments"] for r in c.rows}
    assert pays["2027-01"] == "0.00"  # paid at commencement, part of the right-of-use asset
    assert all(pays[f"2027-{m:02d}"] == "1000.00" for m in range(2, 13))
    assert row(c, "2027-11")["liabClosing"] == "1000.00"  # December's rent, due tomorrow, still owed
    assert c.rows[-1]["month"] == "2027-12" and c.rows[-1]["liabClosing"] == "0.00"


def test_rent_in_arrears_stays_in_the_month_it_covers():
    c = run(terms("2027-01-01", 12, "1000", "monthly", "arrears"))
    assert all(r["payments"] == "1000.00" for r in c.rows)
    assert D(row(c, "2027-11")["liabClosing"]) < D("1000")  # December's rent, discounted by a month
    assert c.rows[-1]["liabClosing"] == "0.00"


@pytest.mark.parametrize("freq", ["monthly", "quarterly", "semiannual", "annual"])
@pytest.mark.parametrize("timing", ["advance", "arrears"])
@pytest.mark.parametrize("start", ["2027-03-01", "2027-03-15"])
def test_every_payment_lands_in_the_month_of_its_due_date_as_month_end_close_expects(freq, timing, start):
    t = terms(start, 36, "2500", freq, timing)
    c = run(t)
    due: dict[str, Decimal] = defaultdict(D)
    for f in build_cash_flows(t):
        if f.at > t["commencementDate"]:  # not the one paid at commencement
            due[f.date[:7]] += f.amount
    assert {r["month"]: D(r["payments"]) for r in c.rows if D(r["payments"])} == {m: v for m, v in due.items() if v}


def test_an_event_on_the_first_pays_that_days_rent_on_the_old_terms_in_the_events_month():
    old = terms("2027-01-01", 24, "1000", "monthly", "advance")
    new = copy.deepcopy(old)
    new["paymentRule"]["amount"] = "1200"
    c = compute([
        {"start": "2027-01-01", "terms": old, "rate": "0.06", "event": "initial"},
        {"start": "2027-07-01", "terms": new, "rate": "0.06", "event": "modification"},
    ], "periodic")
    assert c.ok, [k for k in c.checks if not k["ok"]]
    assert row(c, "2027-06")["payments"] == "1000.00" and not row(c, "2027-06")["hasEvent"]
    assert row(c, "2027-07")["payments"] == "1000.00" and row(c, "2027-07")["hasEvent"]
    assert row(c, "2027-08")["payments"] == "1200.00"
    assert c.rows[-1]["liabClosing"] == "0.00"


def test_a_sublease_paid_in_advance_receives_each_months_rent_in_that_month():
    head = terms("2026-01-01", 60, "10000", "monthly", "arrears")
    sub = {"sublessee": "Tenant Ltd", "endDate": "2030-12-31", "amount": "9000", "frequency": "monthly", "timing": "advance"}
    rec = sublease.record(sub, "2026-11-01", head, "0.08", D(75))
    t = copy.deepcopy(head)
    t["subleases"] = [rec]
    c = compute([
        {"start": "2026-01-01", "terms": head, "rate": "0.08", "event": "initial"},
        {"start": "2026-11-01", "terms": t, "rate": "0.08", "event": "sublease", "scopeDecrease": str(sublease.rou_fraction(rec, []))},
    ], "periodic")
    assert c.ok, [k for k in c.checks if not k["ok"]]
    got = {r["month"]: r["subleaseFinanceReceipts"] for r in c.rows if r["month"] >= "2026-11"}
    assert set(got.values()) == {"9000.00"} and len(got) == 50  # November 2026 to December 2030, one each
    assert row(c, "2026-11")["subleaseNetInvestment"] != "0.00" and c.rows[-1]["subleaseNetInvestment"] == "0.00"


def test_a_leasebacks_financing_paid_in_advance_is_repaid_in_the_month_it_is_due():
    t = terms("2026-01-01", 36, "120000", "annual", "advance")
    t["saleLeaseback"] = {"isSale": True, "carryingAmount": "400000", "fairValue": "600000", "proceeds": "650000"}
    c = run(t, "0.045")
    paid = {r["month"]: r["slbPayments"] for r in c.rows if r["slbPayments"] != "0.00"}
    assert sorted(paid) == ["2027-01", "2028-01"]  # the 2026 payment is at commencement
    assert c.rows[-1]["slbClosing"] == "0.00"
