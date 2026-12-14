"""Exempt leaseback (IFRS 16.5-6) in a sale and leaseback: no right-of-use asset or lease liability, but 100(a) still
recognises only the gain on the rights transferred; the rest reaches the lease expense over the leaseback."""

from collections import defaultdict
from decimal import Decimal

from komputy_workers.leases import fx
from komputy_workers.leases.domain import slb
from komputy_workers.leases.domain.engine import compute

D = Decimal


def _terms(amount: str, **sale) -> dict:
    return {
        "commencementDate": "2026-01-01", "endDate": "2026-12-31", "manualLines": [], "nonLeasePerPayment": "0", "separateNonLease": True,
        "prepaidBeforeCommencement": "0", "initialDirectCosts": "0", "incentivesReceived": "0", "restorationEstimate": "0",
        "paymentRule": {"amount": amount, "frequency": "monthly", "timing": "arrears", "rentFreeMonths": 0, "escalation": {"type": "none"}},
        "saleLeaseback": {"isSale": True, **sale},
    }


def _totals(js: list[dict], kind: str | None = None) -> dict[str, D]:
    out: dict[str, D] = defaultdict(lambda: D(0))
    for j in js:
        if kind is None or j["kind"] == kind:
            out[j["account"]] += D(j["debit"]) - D(j["credit"])
    return out


def test_at_fair_value_the_gain_is_only_on_the_rights_transferred():
    t = _terms("20000", carryingAmount="1000000", fairValue="1800000", proceeds="1800000")
    sl, js = slb.exempt_books(t, t, D("0.06"), "periodic")
    assert sl.exempt and sl.financing == 0 and sl.prepayment == 0
    share = sl.rights / sl.fair_value  # what the 12-month leaseback is worth, as a share of the asset
    assert D("0.12") < share < D("0.14")
    init = _totals(js, "initial")
    assert init["cash_payable"] == D("1800000.00") and init["slb_asset"] == D("-1000000.00")
    assert abs(-init["slb_gain"] - 800000 * (1 - share)) <= D("0.01")
    assert abs(-init["slb_deferred_gain"] - 800000 * share) <= D("0.01")
    assert sum(init.values()) == 0
    assert "rou_cost" not in init and "lease_liability" not in init  # nothing on the balance sheet for the lease (6)
    end = _totals(js)
    assert end["slb_deferred_gain"] == 0  # released in full over the leaseback
    assert end["lease_expense"] == D("240000.00") + init["slb_deferred_gain"]  # the rent, less the gain on the rights kept
    assert end["cash_payable"] == D("1800000.00") - D("240000.00")
    assert sum(end.values()) == 0


def test_the_gain_is_the_same_as_when_the_leaseback_is_on_the_books():
    t = _terms("20000", carryingAmount="1000000", fairValue="1800000", proceeds="1800000")
    on_books = compute([{"start": "2026-01-01", "terms": t, "rate": "0.06", "event": "initial"}], "periodic")
    sl, js = slb.exempt_books(t, t, D("0.06"), "periodic")
    assert abs(sl.gain - on_books.segments[0].slb.gain) < D("0.000001")
    assert abs(_totals(js, "initial")["slb_gain"] - _totals(on_books.journals, "initial")["slb_gain"]) <= D("0.01")  # each entry rounds to its own cent


def test_a_price_above_fair_value_is_the_buyers_financing_repaid_from_the_rent():
    t = _terms("20000", carryingAmount="1000000", fairValue="1800000", proceeds="1900000")
    sl, js = slb.exempt_books(t, t, D("0.06"), "periodic")
    assert sl.financing == D("100000")
    init, end = _totals(js, "initial"), _totals(js)
    assert init["slb_financing"] == D("-100000.00")
    assert end["slb_financing"] == 0  # repaid in full by the last rent
    interest = end["slb_interest"]
    assert D("2500") < interest < D("4000")  # about 6% on a balance that runs down over the year
    # the rent pays the financing and its interest; only the rest is lease expense
    assert end["lease_expense"] == D("240000.00") - D("100000.00") - interest + init["slb_deferred_gain"]
    assert end["cash_payable"] == D("1900000.00") - D("240000.00")
    assert sum(end.values()) == 0


def test_a_price_below_fair_value_is_rent_paid_in_advance():
    t = _terms("20000", carryingAmount="1000000", fairValue="1800000", proceeds="1700000")
    sl, js = slb.exempt_books(t, t, D("0.06"), "periodic")
    assert sl.prepayment == D("100000")
    init, end = _totals(js, "initial"), _totals(js)
    # the gain on the rights kept, less the 100,000 of rent paid in advance, is deferred
    assert abs(-(init["slb_deferred_gain"] + init["slb_deferred_loss"]) - (800000 * sl.rights / sl.fair_value - 100000)) <= D("0.01")
    assert sum(init.values()) == 0
    assert end["slb_deferred_gain"] == 0 and end["slb_deferred_loss"] == 0
    assert end["lease_expense"] == D("240000.00") + init["slb_deferred_gain"] + init["slb_deferred_loss"]
    assert sum(end.values()) == 0


def test_a_loss_on_the_rights_kept_adds_to_the_rent():
    t = _terms("20000", carryingAmount="2000000", fairValue="1800000", proceeds="1800000")
    _, js = slb.exempt_books(t, t, D("0.06"), "periodic")
    init, end = _totals(js, "initial"), _totals(js)
    assert init["slb_deferred_loss"] > 0 and init["slb_gain"] > 0  # a loss: on the rights transferred now, the rest over the leaseback
    assert end["slb_deferred_loss"] == 0
    assert end["lease_expense"] == D("240000.00") + init["slb_deferred_loss"]


def test_not_a_sale_has_no_leaseback_to_exempt():
    t = _terms("20000", carryingAmount="1000000", fairValue="1800000", proceeds="1800000")
    t["saleLeaseback"]["isSale"] = False
    try:
        slb.exempt_books(t, t, D("0.06"), "periodic")
    except ValueError:
        return
    raise AssertionError("a transfer that isn't a sale must be refused")


def test_in_another_currency_the_deferral_leaves_at_the_rate_it_came_in_at():
    """USD leaseback, RWF books: the sale at the rate on its date, the deferred gain released at that same rate, so it
    clears to the franc; the rent takes the difference from the month's average."""
    t = _terms("20000", carryingAmount="1300000000", carryingRate="1300", fairValue="1800000", proceeds="1800000")
    sl, js = slb.exempt_books(t, t, D("0.06"), "periodic")
    assert sl.carrying == D("1000000")  # 1.3bn RWF at 1,300 is USD 1m
    rates = {f"2026-{m:02d}": (D(1280 + 5 * m), D(1278 + 5 * m)) for m in range(1, 13)}  # closing, average: the franc weakens
    tl = fx.translate(js, rates, "2026-12", "USD")
    by_month: dict[str, D] = defaultdict(lambda: D(0))
    acc: dict[str, D] = defaultdict(lambda: D(0))
    for j in tl:
        s = D(j["debit"]) - D(j["credit"])
        by_month[j["month"]] += s
        acc[j["account"]] += s
    assert all(v == 0 for v in by_month.values())  # every month balances in francs
    assert acc["slb_deferred_gain"] == 0  # released at the rate it was deferred at, so nothing is left
    assert acc["slb_asset"] == D("-1300000000.00")  # the asset leaves at its book value
    usd = next(j for j in js if j["kind"] == "initial" and j["account"] == "slb_deferred_gain")
    first = next(j for j in tl if j["kind"] == "initial" and j["account"] == "slb_deferred_gain")
    assert D(first["credit"]) == r(D(usd["credit"]) * 1300)  # at the sale's rate, not January's average


def r(x: D) -> D:
    return x.quantize(D("0.01"))


def test_the_note_says_the_leaseback_is_off_the_books_and_what_waits():
    from komputy_workers.leases.disclosures import sale_leaseback_note

    t = _terms("20000", carryingAmount="1000000", fairValue="1800000", proceeds="1900000")
    sl, js = slb.exempt_books(t, t, D("0.06"), "periodic")
    owed = sum((D(j["credit"]) - D(j["debit"]) for j in js if j["account"] == "slb_financing" and j["month"] <= "2026-06"), D(0))
    note = sale_leaseback_note([{"name": "Depot", "slb": sl.to_json(), "commencement": "2026-01-01", "rows": [], "exempt": "short_term", "slbOwed": owed}],
                               "2025-01", "2026-06-30", "USD")
    assert note is not None
    text = note["text"][0]
    assert "short-term lease" in text and "no right-of-use asset or lease liability" in text
    assert "relating to the rights the leaseback keeps is deferred" in text
    assert "financing from the buyer" in text and f"{owed:.2f}" in text
