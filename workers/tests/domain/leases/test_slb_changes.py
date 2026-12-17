"""Changes to a sale and leaseback after it starts, on the balance sheet or expensed: the buyer's financing is repaid only by
rent that is really due, and what is deferred on an expensed leaseback reaches profit or loss once."""

import copy
from collections import defaultdict
from decimal import Decimal

import pytest

from komputy_workers.leases import fx
from komputy_workers.leases.domain import slb
from komputy_workers.leases.domain.engine import (
    BOUNDARY,
    compute,
    contract_flows,
    exempt_impact,
    exempt_walk,
    paid_at_start,
    r2,
)

D = Decimal
PRICES = {"above": "1900000", "at": "1800000", "below": "1750000"}


def _terms(end="2028-12-31", price="above", sale=True, timing="arrears", steps=(), **more) -> dict:
    return {
        "commencementDate": "2026-01-01", "endDate": end,
        "paymentRule": {"amount": "20000", "frequency": "monthly", "timing": timing, "escalation": {"type": "none"}, "amountSteps": [{"from": a, "amount": b} for a, b in steps]},
        "saleLeaseback": {"isSale": sale, "carryingAmount": "1000000", "fairValue": "1800000", "proceeds": PRICES[price] if sale else "600000", **more},
    }


def _in(t: dict, start="2026-01-01", event="initial", **more) -> dict:
    return {"start": start, "terms": t, "rate": "0.06", "event": event, **more}


def _totals(js: list[dict], until: str = "9999") -> dict[str, D]:
    out: dict[str, D] = defaultdict(lambda: D(0))
    for j in js:
        if j["month"] <= until:
            out[j["account"]] += D(j["debit"]) - D(j["credit"])
    return out


def _cash(inputs: list[dict]) -> D:
    return r2(D(inputs[0]["terms"]["saleLeaseback"]["proceeds"]) - sum((f.amount for f in contract_flows(inputs)), D(0)))


def _change(first: dict, what: str, on: str, end: str, **kw) -> dict:
    if what == "termination":
        return _in(first["terms"], on, "termination", terminationPenalty="5000")
    steps = {"up": [(on, "25000")], "down": [(on, "14000")], "tiny": [(on, "900")], "term": []}[what]
    return _in(_terms(end, steps=steps, **kw), on, "term" if what == "term" else "modification")


@pytest.mark.parametrize("timing", ["arrears", "advance"])
@pytest.mark.parametrize("on", ["2027-07-01", "2027-07-15"])
@pytest.mark.parametrize("what, end", [("termination", "2028-12-31"), ("term", "2027-12-31"), ("term", "2029-12-31"), ("up", "2028-12-31"), ("down", "2028-12-31"), ("tiny", "2028-12-31")])
@pytest.mark.parametrize("kind", ["above", "at", "below", "loan", "loan with buy-back"])
def test_on_the_balance_sheet_the_cash_is_the_contracts(kind, what, end, on, timing):
    kw = {"timing": timing, **({"price": kind} if kind in PRICES else {"sale": False, **({"repurchasePrice": "100000"} if "buy" in kind else {})})}
    first = _in(_terms(**kw))
    inputs = [first, _change(first, what, on, end, **kw)]
    c = compute(inputs)
    assert c.ok, [x for x in c.checks if not x["ok"]]
    t = _totals(c.journals)
    back = D("100000") if "buy" in kind and what != "termination" else D(0)  # the price paid to buy the asset back
    assert abs(t["cash_payable"] - _cash(inputs) + back) <= D("0.02")
    assert t["slb_financing"] == 0 and t["lease_liability"] == 0 and t["rou_cost"] + t["rou_accdep"] == 0
    assert D(c.rows[-1].get("slbClosing", "0")) == 0
    # what the schedule says was gained is what the journals say
    assert abs(sum(D(r["gainLoss"]) for r in c.rows) + t["modification_gain_loss"]) <= D("0.02")
    if not first["terms"]["saleLeaseback"]["isSale"]:  # 103: never a lease, whatever changes
        assert not t["depreciation_expense"] and not t["interest_expense"]


def test_the_financing_extinguished_is_its_balance_that_day():
    first = _in(_terms())
    c = compute([first, _in(first["terms"], "2027-07-01", "termination")])
    before, month = next(r for r in c.rows if r["month"] == "2027-06"), next(r for r in c.rows if r["month"] == "2027-07")
    assert month["slbReleased"] == before["slbClosing"] and D(month["slbReleased"]) > 50000
    assert month["slbInterest"] == month["slbPayments"] == "0.00"
    shown = c.segments[-1].to_json()
    assert (shown["loanBefore"], shown["loanAfter"]) == (before["slbClosing"], "0.00")
    assert abs(D(c.segments[-1].to_json()["gainLoss"]) - D(month["gainLoss"])) <= D("0.01")


def test_a_rent_rise_or_a_longer_term_leaves_the_financing_alone():
    first = _in(_terms())
    plain = [r["slbClosing"] for r in compute([first]).rows]
    for ch in (_change(first, "up", "2027-07-01", "2028-12-31"), _change(first, "term", "2027-07-01", "2029-12-31")):
        rows = compute([first, ch]).rows
        assert [r["slbClosing"] for r in rows][: len(plain)] == plain and not any("slbReleased" in r for r in rows)


def test_financing_a_change_ended_does_not_come_back_with_a_later_one():
    first = _in(_terms())
    inputs = [first, _in(_terms("2027-12-31"), "2027-07-01", "term"), _in(_terms("2028-12-31"), "2027-10-01", "term")]
    c = compute(inputs)
    t = _totals(c.journals)
    assert c.ok and t["cash_payable"] == _cash(inputs) and D(next(r for r in c.rows if r["month"] == "2027-12")["slbClosing"]) == 0


def test_a_loan_from_the_buyer_is_remeasured_at_its_original_rate():
    first = _in(_terms(sale=False))
    c = compute([first, _change(first, "up", "2027-07-01", "2028-12-31", sale=False)])
    rate = c.segments[0].slb.rate
    plain = compute([first]).rows
    june = D(next(r for r in plain if r["month"] == "2027-06")["slbClosing"])
    july = next(r for r in c.rows if r["month"] == "2027-07")
    assert -D(july["slbReleased"]) > 0  # more rent to pay: a loss
    assert abs((june - D(july["slbReleased"])) * ((1 + rate) ** (D(1) / 12)) - D("25000") - D(july["slbClosing"])) < D("1")


# ─── the leaseback is expensed ───


def short(**kw) -> dict:
    return _in(_terms("2026-12-31", **kw))


@pytest.mark.parametrize("timing", ["arrears", "advance"])
@pytest.mark.parametrize("on", ["2026-07-01", "2026-07-15"])
@pytest.mark.parametrize("what, end", [("termination", "2026-12-31"), ("term", "2026-09-30"), ("term", "2027-05-31"), ("up", "2026-12-31"), ("down", "2026-12-31"), ("tiny", "2026-12-31")])
@pytest.mark.parametrize("price", list(PRICES))
def test_expensed_everything_clears_and_the_cash_is_the_contracts(price, what, end, on, timing):
    first = short(price=price, timing=timing)
    inputs = [first, _change(first, what, on, end, price=price, timing=timing)]
    js = slb.exempt_books(inputs, "periodic")[1]
    t = _totals(js)
    assert abs(t["cash_payable"] - _cash(inputs)) <= D("0.02")
    assert t["slb_financing"] == t["slb_deferred_gain"] == t["slb_deferred_loss"] == 0 and sum(t.values()) == 0
    # nothing before the change moves
    was = _totals(slb.exempt_books([first], "periodic")[1], "2026-06")
    assert _totals(js, "2026-06") == was
    by_month: dict[str, D] = defaultdict(lambda: D(0))
    for j in js:
        by_month[j["month"]] += D(j["debit"]) - D(j["credit"])
    assert not any(by_month.values())
    if what == "termination":
        assert max(by_month) == "2026-07"
    assert "rou_cost" not in t and "lease_liability" not in t


def test_the_rest_is_spread_evenly_after_the_change():
    first = short(price="at")
    sl, js = slb.exempt_books([first, _change(first, "term", "2026-07-01", "2027-03-31", price="at")], "periodic")
    rel = {j["month"]: D(j["debit"]) for j in js if j["account"] == "slb_deferred_gain" and j["kind"] == "slb_release"}
    left = r2(sl.deferred) - sum(v for m, v in rel.items() if m < "2026-07")
    assert abs(rel["2026-07"] - left * 31 / 274) < D("0.02") and max(rel) == "2027-03"


def test_an_expensed_leaseback_goes_onto_the_balance_sheet_with_what_was_deferred():
    for price in PRICES:
        first = short(price=price)
        inputs = [first, _in(_terms("2028-12-31", price=price), "2026-07-01", "term", capitalised=True)]
        c = compute(inputs)
        assert c.ok, [x for x in c.checks if not x["ok"]]
        t, j0 = _totals(c.journals), _totals([j for j in c.journals if j["month"] == "2026-07" and j["kind"] == "initial"])
        june = _totals(c.journals, "2026-06")
        assert june == _totals(slb.exempt_books([first], "periodic")[1], "2026-06")  # what was expensed stays
        assert t["slb_deferred_gain"] == t["slb_deferred_loss"] == t["slb_financing"] == t["lease_liability"] == 0
        assert t["rou_cost"] + t["rou_accdep"] == 0 and abs(t["cash_payable"] - _cash(inputs)) <= D("0.02") and sum(t.values()) == 0
        # the asset: the liability, the rent paid so far and not expensed (24(b)), less the gain on the rights kept still
        # deferred (or plus the loss or rent paid ahead)
        left = -(june["slb_deferred_gain"] + june["slb_deferred_loss"])
        sl, segs = slb.followed(inputs, "periodic")
        ahead = sum(f.amount for f in slb.lease_part(sl, contract_flows(inputs)) if f.date < "2026-07-01") - exempt_walk(segs[:1], "2026-07-01")[1]
        assert abs(ahead) < 1000  # 181 days are a little less than half of the year's rent
        assert abs(j0["rou_cost"] - (D(c.rows[6]["additions"]) + ahead - left)) <= D("0.02")
        assert j0["slb_deferred_gain"] + j0["slb_deferred_loss"] == left
        assert "restoration_provision" not in t
        assert c.rows[6]["month"] == "2026-07" and all(r["liabClosing"] == "0.00" for r in c.rows[:6])
        if price == "above":  # one loan, all the way through
            fin = [D(r["slbClosing"]) for r in c.rows]
            assert fin[5] > fin[6] > fin[10] > 0 and fin[11] == 0 and c.rows[0]["slbGain"] != "0.00"
        else:
            assert not t["slb_interest"]
        assert paid_at_start(inputs) == {}


def test_the_assets_floor_is_zero():
    first = short(price="at")
    inputs = [first, _in(_terms("2028-12-31", price="at", steps=[("2026-07-01", "400")]), "2026-07-01", "modification", capitalised=True)]
    c = compute(inputs)
    t = _totals(c.journals)
    assert c.ok and t["rou_cost"] == 0 and t["slb_deferred_gain"] == 0 and t["modification_gain_loss"] < 0 and sum(t.values()) == 0
    assert sum(D(r["gainLoss"]) for r in c.rows) == -t["modification_gain_loss"]


def test_a_later_change_after_it_moved():
    first = short()
    inputs = [first, _in(_terms("2028-12-31"), "2026-07-01", "term", capitalised=True), _in(_terms("2028-12-31"), "2026-10-01", "termination")]
    c = compute(inputs)
    t = _totals(c.journals)
    assert c.ok and abs(t["cash_payable"] - _cash(inputs)) <= D("0.02") and t["slb_financing"] == 0 and t["rou_cost"] + t["rou_accdep"] == 0
    again = compute(inputs)
    assert again.journals == c.journals  # nothing is kept from one run to the next


def test_what_the_form_shows():
    first = short()
    ch = [first, _change(first, "up", "2026-07-01", "2026-12-31")]
    sl, before = slb.followed(ch[:1], "periodic")
    after = slb.followed(ch, "periodic")[1]
    x = exempt_impact(before, after, slb.deferred_left(sl, before, "2026-07-01"))
    for k, inputs in (("before", ch[:1]), ("after", ch)):
        js = slb.exempt_books(inputs, "periodic")[1]
        assert abs(D(x[k]) - (_totals(js)["lease_expense"] - _totals(js, "2026-06")["lease_expense"])) <= D("0.02")
    assert D(x["after"]) - D(x["before"]) == 30000


def test_in_another_currency_the_books_still_clear():
    sale = {"carryingAmount": "1300000000", "carryingRate": "1300"}
    rates = {f"{y}-{m:02d}": (D(1280 + 5 * m + 60 * (y - 2026)), D(1278 + 5 * m + 60 * (y - 2026))) for y in (2026, 2027, 2028) for m in range(1, 13)}
    first = copy.deepcopy(short())
    first["terms"]["saleLeaseback"] |= sale
    for ch in (_in(_terms("2028-12-31", **sale), "2026-07-01", "term", capitalised=True), _in(first["terms"], "2026-07-01", "termination")):
        inputs = [first, ch]
        c = compute(inputs) if ch.get("capitalised") else None
        js = c.journals if c else slb.exempt_books(inputs, "periodic")[1]
        tl = fx.translate(js, rates, "2028-12", "USD")
        t = _totals(tl)
        assert sum(t.values()) == 0
        assert all(t[a] == 0 for a in ("slb_deferred_gain", "slb_financing", "lease_liability")), dict(t)
        assert abs(t["rou_cost"] + t["rou_accdep"]) <= 1
        if c:  # the notes' rows follow the journals
            rows = fx.rows_from(tl, c.rows, "2028-12", D(1))
            assert D(rows[-1]["slbClosing"]) == 0 and D(rows[-1]["liabClosing"]) == 0
            jul = [j for j in tl if j["month"] == "2026-07" and j["kind"] == "initial" and j["account"] == "lease_liability"]
            assert D(jul[0]["credit"]) == r2(D(c.rows[6]["additions"]) * rates["2026-07"][1])  # the difference is the asset's, not the liability's


def test_the_financing_is_worth_the_price_above_fair_value_at_the_start():
    sl, _ = slb.followed([short()], "periodic")
    assert r2(sl.balance("2026-01-01") + sl.at_commencement("2026-01-01")) == 100000 and sl.balance(("2026-01-01", BOUNDARY)) == sl.balance("2026-01-01")


def _ended(e: dict, penalty: str = "20000") -> list[dict]:
    first = _in(_terms(sale=False))
    t = {**first["terms"], "saleLeaseback": {**first["terms"]["saleLeaseback"], "ended": e}}
    return [first, _in(t, "2027-07-01", "termination", terminationPenalty=penalty)]


def test_a_loan_from_the_buyer_paid_off_early_leaves_the_asset_where_it_is():
    """103 and IFRS 9.3.3.3: the loan's balance less what is paid is a gain or loss; no asset moves."""
    c = compute(_ended({"outcome": "kept"}), "periodic")
    t = _totals(c.journals)
    loan = c.segments[-1].slb_released
    assert c.ok and loan > 0 and t["slb_financing"] == 0 and t["slb_asset"] == 0 and t["slb_gain"] == 0
    assert {x["month"]: x for x in c.rows}["2027-07"]["gainLoss"] == str(r2(loan) - 20000)


@pytest.mark.parametrize("ca", ["350000", "0"])
def test_when_the_buyer_keeps_the_asset_it_is_sold_that_day(ca):
    """103 then IFRS 15: the asset leaves at its carrying amount, and the loan extinguished less what is paid and less
    that carrying amount is the gain or loss on the sale, not a lease change."""
    c = compute(_ended({"outcome": "sold", "carryingAmount": ca}), "periodic")
    t, loan = _totals(c.journals), r2(compute(_ended({"outcome": "kept"}), "periodic").segments[-1].slb_released)
    assert c.ok and t["slb_financing"] == 0 and t["modification_gain_loss"] == 0
    assert t["slb_asset"] == -D(ca) and -t["slb_gain"] == loan - 20000 - D(ca)
    r = {x["month"]: x for x in c.rows}["2027-07"]
    assert (r["gainLoss"], r["slbGain"]) == ("0.00", str(loan - 20000 - D(ca)))
    assert sum((D(j["debit"]) - D(j["credit"]) for j in c.journals), D(0)) == 0


def test_a_sale_at_the_end_in_another_currency_keeps_the_book_value_in_your_own():
    c = compute(_ended({"outcome": "sold", "carryingAmount": "455000000", "carryingRate": "1300"}), "periodic")
    out = next(j for j in c.journals if j["kind"] == "slb_sold" and j["account"] == "slb_asset")
    assert (out["credit"], out["functional"], out["spot"]) == ("350000.00", "-455000000.00", "1300")
    js = fx.translate(c.journals, {r["month"]: (D(1300), D(1300)) for r in c.rows}, "2029-12", "USD")
    assert sum((D(j["debit"]) - D(j["credit"]) for j in js if j["account"] == "slb_asset" and j["kind"] == "slb_sold"), D(0)) == -455000000


def test_ending_early_asks_what_happened_to_the_asset():
    assert "Say what happened" in slb.end_errors(None, False)["slbEnd"]
    assert "carrying amount" in slb.end_errors({"outcome": "sold"}, False)["slbEnd"]
    assert slb.end_errors({"outcome": "sold", "carryingAmount": "100"}, True)["slbRate"]
    assert slb.end_errors({"outcome": "sold", "carryingAmount": "100", "carryingRate": "1300"}, False)["slbRate"]
    assert not slb.end_errors({"outcome": "kept"}, True) and not slb.end_errors({"outcome": "sold", "carryingAmount": "0"}, False)
