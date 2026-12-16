"""Rent due in the next 30 days: the contract's own due dates, on every lease, expensed or not."""

from decimal import Decimal

from komputy_workers.leases.domain.engine import payments_due
from komputy_workers.leases.reports import latest_closing

D = Decimal


def seg(timing="advance", freq="monthly", steps=(), event="initial", start="2026-01-01", **kw):
    rule = {"amount": "1000", "frequency": freq, "timing": timing, "escalation": {"type": "none"}, "amountSteps": list(steps)}
    return {"start": start, "event": event, "terms": {"commencementDate": "2026-01-01", "endDate": "2027-12-31", "paymentRule": rule}, **kw}


def due(segs, start, days=30):
    return [(f.date, f.amount) for f in payments_due(segs, start, days)]


def test_only_what_falls_due_in_the_window():
    assert due([seg()], "2026-12-16") == [("2027-01-01", D(1000))]
    assert due([seg("arrears")], "2026-12-16") == [("2026-12-31", D(1000))]
    assert due([seg()], "2026-12-01") == [("2026-12-01", D(1000))]  # due today counts, the 31st day doesn't
    assert due([seg(freq="quarterly")], "2026-11-15") == []
    assert due([seg()], "2028-01-01") == []  # the lease is over


def test_a_change_and_an_early_end_are_followed():
    assert due([seg(), seg(steps=[{"from": "2027-01-01", "amount": "1300"}], event="modification", start="2027-01-01")], "2026-12-16") == [("2027-01-01", D(1300))]
    ended = seg(event="termination", start="2026-12-20", terminationPenalty="500")
    assert due([seg(), ended], "2026-12-16") == [("2026-12-20", D(500))]
    assert due([seg(), ended], "2026-12-21") == []


def test_the_rate_is_the_latest_one_so_far():
    rates = {"2026-10": (D(1300), D(1290)), "2026-11": (D(1310), D(1305)), "2027-01": (D(1400), D(1390))}
    assert latest_closing(rates, "2026-12") == D(1310)
    assert latest_closing({}, "2026-12") is None and latest_closing({"2027-01": (D(1), D(1))}, "2026-12") is None
