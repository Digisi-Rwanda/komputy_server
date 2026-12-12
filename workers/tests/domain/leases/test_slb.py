"""Sale and leaseback, seller-lessee: IFRS 16.98-103 and 102A, checked against the Standard's Illustrative Examples."""

from decimal import Decimal

import pytest

from komputy_workers.leases.domain import slb
from komputy_workers.leases.domain.engine import compute

D = Decimal


def _terms(start: str, end: str, amount: str, frequency: str = "annual", **sale) -> dict:
    t = {
        "commencementDate": start, "endDate": end, "manualLines": [], "nonLeasePerPayment": "0", "separateNonLease": True,
        "prepaidBeforeCommencement": "0", "initialDirectCosts": "0", "incentivesReceived": "0", "restorationEstimate": "0",
        "paymentRule": {"amount": amount, "frequency": frequency, "timing": "arrears", "rentFreeMonths": 0, "escalation": {"type": "none"}},
    }
    if sale:
        t["saleLeaseback"] = sale
    return t


def _run(terms: dict, rate: str):
    return compute([{"start": terms["commencementDate"], "terms": terms, "rate": rate, "event": "initial"}], "periodic")


def _initial(c) -> dict[str, D]:
    out: dict[str, D] = {}
    for j in c.journals:
        if j["kind"] == "initial":
            out[j["account"]] = out.get(j["account"], D(0)) + D(j["debit"]) - D(j["credit"])
    return out


def test_example_24_above_market_terms():
    """IE11 Example 24: building at cost 1,000,000 sold for 2,000,000 (fair value 1,800,000), 18 x 120,000 at 4.5%."""
    t = _terms("2026-01-01", "2043-12-31", "120000", isSale=True, carryingAmount="1000000", fairValue="1800000", proceeds="2000000")
    c = _run(t, "0.045")
    assert c.ok, [k for k in c.checks if not k["ok"]]
    s0 = c.segments[0]
    assert abs(s0.L0 - D("1259200")) < 100  # the example rounds the present value to the nearest hundred
    assert abs(s0.R0 - D("699555")) < 60
    j = _initial(c)
    assert j["cash_payable"] == D("2000000.00")
    assert j["slb_asset"] == D("-1000000.00")
    assert j["slb_financing"] == D("-200000.00")
    assert abs(j["slb_gain"] + D("240355")) < 60
    assert sum(j.values()) == 0
    # the buyer's financing is repaid out of the rent: 16,447 of each 120,000 (the lease takes 103,553)
    first_pay = next(r for r in c.rows if D(r["payments"]) > 0)
    assert abs(D(first_pay["slbPayments"]) - D("16447")) < 2
    assert abs(D(first_pay["payments"]) - D("103553")) < 2
    assert abs(D(first_pay["slbPayments"]) + D(first_pay["payments"]) - D("120000")) <= D("0.01")
    assert c.rows[-1]["slbClosing"] == "0.00"


def test_example_25_at_fair_value_gain_split():
    """IE12 Example 25: sold at fair value 1,800,000, cost 1,000,000; the leaseback keeps 25%: ROU 250,000, gain 600,000."""
    # 5 equal annual payments whose present value at 3% is 450,000 (Approach 2's 98,260)
    t = _terms("2026-01-01", "2030-12-31", "98259.68", isSale=True, carryingAmount="1000000", fairValue="1800000", proceeds="1800000")
    c = _run(t, "0.03")
    assert c.ok
    s0 = c.segments[0]
    assert abs(s0.L0 - D("450000")) < 1
    assert abs(s0.R0 - D("250000")) < 1
    j = _initial(c)
    assert abs(j["slb_gain"] + D("600000")) < 1
    assert "slb_financing" not in j
    # Approach 2 table, year 1: interest 13,500, closing 365,240; depreciation 50,000 a year
    y1 = [r for r in c.rows if r["month"] <= "2026-12"]
    assert abs(sum(D(r["interest"]) for r in y1) - D("13500")) < 1
    assert abs(D(y1[-1]["liabClosing"]) - D("365240")) < 1
    assert abs(sum(D(r["depreciation"]) for r in y1) - D("50000")) < 1


def test_below_market_price_is_a_prepayment():
    """101(a): sold 200,000 under fair value; the shortfall is rent paid in advance, so it adds to the leaseback's value."""
    t = _terms("2026-01-01", "2030-12-31", "50000", isSale=True, carryingAmount="600000", fairValue="1000000", proceeds="800000")
    c = _run(t, "0.05")
    assert c.ok
    s0, sl = c.segments[0], c.segments[0].slb
    assert sl.prepayment == D("200000") and sl.financing == 0
    assert abs(sl.rights - (s0.L0 + D("200000"))) < D("0.01")
    assert abs(s0.R0 - D("600000") * sl.rights / D("1000000")) < D("0.01")
    j = _initial(c)
    assert j["cash_payable"] == D("800000.00") and sum(j.values()) == 0


def test_not_a_sale_is_a_financing():
    """103: the asset stays; the proceeds are a financial liability repaid by the rent and the repurchase price."""
    t = _terms("2026-01-01", "2030-12-31", "10000", frequency="monthly", isSale=False, proceeds="500000", repurchasePrice="100000")
    c = _run(t, "0.08")
    assert c.ok, [k for k in c.checks if not k["ok"]]
    s0 = c.segments[0]
    assert s0.L0 == 0 and s0.R0 == 0
    j = _initial(c)
    assert j == {"cash_payable": D("500000.00"), "slb_financing": D("-500000.00")}
    assert all(r["liabClosing"] == "0.00" and r["rouClosing"] == "0.00" for r in c.rows)
    interest = sum(D(r["slbInterest"]) for r in c.rows)
    assert abs(interest - (D("600000") + D("100000") - D("500000"))) <= D("0.01")
    assert c.rows[-1]["slbClosing"] == "0.00"


def test_errors():
    assert slb.errors(_terms("2026-01-01", "2030-12-31", "1", isSale=True, proceeds="0", fairValue="0", carryingAmount="1")) == {
        "slbProceeds": "Enter what the buyer paid.", "slbFairValue": "Enter the asset's fair value on the date of sale."}
    bad = _terms("2026-01-01", "2030-12-31", "1", isSale=True, proceeds="10", fairValue="10", carryingAmount="1")
    bad["incentivesReceived"] = "5"
    assert "slb" in slb.errors(bad)
    assert slb.errors(_terms("2026-01-01", "2030-12-31", "1")) == {}


def test_leaseback_worth_more_than_the_asset_is_refused():
    t = _terms("2026-01-01", "2045-12-31", "100000", isSale=True, carryingAmount="100000", fairValue="200000", proceeds="200000")
    with pytest.raises(ValueError, match="worth more than the asset's fair value"):
        _run(t, "0.05")


def test_notes_show_the_gain_the_financing_and_the_checklist():
    from komputy_workers.leases.disclosures import ITEMS, build

    t = _terms("2026-01-01", "2043-12-31", "120000", isSale=True, carryingAmount="1000000", fairValue="1800000", proceeds="2000000")
    c = _run(t, "0.045")
    lz = {"code": "B1", "name": "Head office", "assetClass": "property", "currency": "RWF", "exempt": None, "rows": c.rows, "expense": {},
          "rate": D("0.045"), "commencement": "2026-01-01", "options": [], "indexLinked": False, "slb": c.segments[0].to_json()["slb"]}
    pack = build([lz], "2026-12", 1, "RWF", {}, list(ITEMS))
    note = next(n for n in pack["notes"] if n["id"] == "slb")
    assert "sold on 2026-01-01 for RWF 2000000.00" in note["text"][0] and "IFRS 16.101(b)" in note["text"][0]
    pl = next(n for n in pack["notes"] if n["id"] == "pl")["tables"][0]["rows"]
    gain = next(r for r in pl if r["label"] == "(Gain) or loss on sale and leaseback")
    assert gain["values"][0] == "-240355.99" and gain["values"][1] == "0.00"
    assert any(r["label"] == "Interest on sale and leaseback financing" for r in pl)
    assert next(x for x in pack["checklist"] if x["item"] == "sale_leaseback_gains")["status"] == "included"
    # an ordinary year without one: no note, no rows, and the checklist says so
    plain = build([{**lz, "slb": None, "rows": _run(_terms("2026-01-01", "2030-12-31", "1000"), "0.05").rows}], "2026-12", 1, "RWF", {}, list(ITEMS))
    assert not any(n["id"] == "slb" for n in plain["notes"])
    assert next(x for x in plain["checklist"] if x["item"] == "sale_leaseback_gains")["note"] == "No sale and leaseback in either year"


def test_ifrs18_puts_the_gain_in_operating_and_financing_interest_in_financing():
    from komputy_workers.leases import ifrs18
    from komputy_workers.leases.disclosures import categorised

    t = _terms("2026-01-01", "2043-12-31", "120000", isSale=True, carryingAmount="1000000", fairValue="1800000", proceeds="2000000")
    rows = _run(t, "0.045").rows
    pl = {"short_term": D(0), "low_value": D(0), "gainLoss": D(0), "slbGain": sum(D(r["slbGain"]) for r in rows[:12]),
          "slbInterest": sum(D(r["slbInterest"]) for r in rows[:12])}
    zero = {"pl": {k: D(0) for k in pl}, "liab": {"interest": D(0)}}
    now = {"pl": pl, "liab": {"interest": sum(D(r["interest"]) for r in rows[:12])}}
    out = categorised({"categories": ifrs18.DEFAULTS["categories"]}, [], {}, {}, now, zero)
    labels = [r["label"] for r in out]
    fin = labels.index(ifrs18.CATEGORY["financing"])
    assert labels.index("(Gain) or loss on sale and leaseback") < fin < labels.index("Interest on sale and leaseback financing")
