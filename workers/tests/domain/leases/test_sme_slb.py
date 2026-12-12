"""IFRS for SMEs 20.32-20.35, seller-lessee, checked against the IFRS Foundation's Module 20 examples 57-62."""

from datetime import date
from decimal import Decimal
from types import SimpleNamespace

import pytest

from komputy_workers.leases import disclosures, rules, sme

D = Decimal


def _terms(start: str, end: str, amount: str, frequency: str = "annual", **sale) -> dict:
    t = {
        "commencementDate": start, "endDate": end, "manualLines": [], "nonLeasePerPayment": "0", "separateNonLease": True,
        "prepaidBeforeCommencement": "0", "initialDirectCosts": "0", "incentivesReceived": "0", "restorationEstimate": "0",
        "paymentRule": {"amount": amount, "frequency": frequency, "timing": "arrears", "rentFreeMonths": 0, "escalation": {"type": "none"}},
    }
    if sale:
        t["saleLeaseback"] = {"isSale": True, **sale}
    return t


def _v(terms: dict) -> SimpleNamespace:
    return SimpleNamespace(terms=terms, event="initial", effective_date=date.fromisoformat(terms["commencementDate"]), rate={"value": "0.05"},
                           assessment={"exemption": "none"}, scope_decrease=None, termination_penalty=None)


def _row(decision=None, **facts) -> SimpleNamespace:
    return SimpleNamespace(decision=decision, facts=facts)


@pytest.fixture(autouse=True)
def _guide(monkeypatch: pytest.MonkeyPatch) -> None:
    async def params(_conn, key, _on):
        return dict(sme.GUIDE)

    monkeypatch.setattr(rules, "params", params)


def _sale(**kw) -> dict:
    return {"isSale": True, **kw}


def _by(js: list[dict], account: str, months: tuple[str, str] | None = None) -> D:
    """Credit less debit on one account (a gain is positive)."""
    return sum((D(j["credit"]) - D(j["debit"]) for j in js if j["account"] == account and (months is None or months[0] <= j["month"] <= months[1])), D(0))


def test_measure_follows_20_33_and_20_34() -> None:
    # Ex 57: finance leaseback, sold at fair value 120,000, carried at 90,000: all 30,000 deferred
    m = sme.slb_measure(_sale(carryingAmount="90000", fairValue="120000", proceeds="120000"), "finance")
    assert (m["recognised"], m["deferredGain"], m["deferredLoss"]) == ("0.00", "30000.00", "0.00")
    # Ex 58: operating leaseback at fair value: the 15,000 gain at once
    m = sme.slb_measure(_sale(carryingAmount="85000", fairValue="100000", proceeds="100000"), "operating")
    assert (m["recognised"], m["deferredGain"], m["deferredLoss"]) == ("15000.00", "0.00", "0.00")
    # Ex 59 and 60: below fair value but above carrying amount: the 10,000 gain at once, compensated or not
    for comp in (False, True):
        m = sme.slb_measure(_sale(carryingAmount="85000", fairValue="100000", proceeds="95000", rentBelowMarket=comp), "operating")
        assert (m["recognised"], m["deferredGain"], m["deferredLoss"]) == ("10000.00", "0.00", "0.00")
    # Ex 61: sold for 80,000, below carrying amount, made up for by low rent: the 5,000 loss deferred
    m = sme.slb_measure(_sale(carryingAmount="85000", fairValue="100000", proceeds="80000", rentBelowMarket=True), "operating")
    assert (m["recognised"], m["deferredGain"], m["deferredLoss"]) == ("0.00", "0.00", "5000.00")
    # ...and the same loss not made up for is recognised at once
    m = sme.slb_measure(_sale(carryingAmount="85000", fairValue="100000", proceeds="80000"), "operating")
    assert (m["recognised"], m["deferredLoss"]) == ("-5000.00", "0.00")
    # Ex 62: sold for 110,000 against a fair value of 95,000: 10,000 now, the 15,000 excess deferred
    m = sme.slb_measure(_sale(carryingAmount="85000", fairValue="95000", proceeds="110000"), "operating")
    assert (m["recognised"], m["deferredGain"], m["deferredLoss"]) == ("10000.00", "15000.00", "0.00")


def test_ex_61_loss_released_with_the_rent() -> None:
    t = _terms("2027-01-01", "2029-12-31", "2156", carryingAmount="85000", fairValue="100000", proceeds="80000", rentBelowMarket=True)
    m = sme.slb_measure(t["saleLeaseback"], "operating")
    js, pl = sme.slb_journals(m, t)
    assert sum(D(j["debit"]) for j in js) == sum(D(j["credit"]) for j in js)
    sale = [j for j in js if j["month"] == "2027-01" and j["kind"] == "slb" and j["date"] == "2027-01-01"]
    assert {j["account"]: D(j["debit"]) - D(j["credit"]) for j in sale} == {"cash_payable": D("80000"), "slb_asset": D("-85000"), "slb_deferred_loss": D("5000")}
    # one payment a year, in December: the loss goes with it, 1,666.67 a year (the module rounds to 1,667)
    assert _by(js, "slb_gain", ("2027-01", "2027-12")) == D("-1666.67")
    assert _by(js, "slb_deferred_loss") == D("-5000.00") + D("5000.00")  # set up, then released in full
    assert sum(pl.values(), D(0)) == D("-5000.00")


@pytest.mark.asyncio
async def test_ex_62_operating_leaseback_books() -> None:
    t = _terms("2027-01-01", "2029-12-31", "9500", carryingAmount="85000", fairValue="95000", proceeds="110000")
    b = await sme.sme_books(None, [_v(t)], _row("operating"), "periodic")
    assert b["treatment"] == "operating" and b["classification"]["saleLeaseback"]["deferredGain"] == "15000.00"
    js = b["journals"]
    assert sum(D(j["debit"]) for j in js) == sum(D(j["credit"]) for j in js)
    assert _by(js, "slb_gain", ("2027-01", "2027-01")) == D("10000.00") + D("416.67")  # the gain now, and January's release
    assert _by(js, "slb_gain", ("2027-01", "2027-12")) == D("15000.00")  # 10,000 + 5,000 released in year one
    assert abs(-_by(js, "lease_expense", ("2027-01", "2027-12")) - D("9500")) < 10  # straight-line by day: 365 of 1,096 days


@pytest.mark.asyncio
async def test_ex_57_finance_leaseback_books() -> None:
    t = _terms("2027-01-01", "2029-12-31", "44066", carryingAmount="90000", fairValue="120000", proceeds="120000")
    b = await sme.sme_books(None, [_v(t)], _row("finance"), "periodic")
    assert b["treatment"] == "capitalised" and b["ok"]
    seg = b["segments"][0]
    assert abs(D(seg["L0"]) - D("120000")) < 2  # the leased machine and the liability at 120,000 (the example's present value)
    assert "slb" not in seg  # Section 20 has no IFRS 16 financing split
    rows = b["rows"]
    year1 = sum((D(r["slbGain"]) for r in rows if r["month"] <= "2027-12"), D(0))
    assert year1 == D("10000.00")  # 30,000 released over three years
    assert rows[-1]["slbDeferred"] == "0.00" and rows[0]["slbDeferred"] == "29166.67"
    js = b["journals"]
    assert sum(D(j["debit"]) for j in js) == sum(D(j["credit"]) for j in js)
    assert _by(js, "slb_deferred_gain") == D("0.00")  # deferred at the sale, released in full


def test_note_describes_the_terms() -> None:
    m = sme.slb_measure(_sale(carryingAmount="85000", fairValue="95000", proceeds="110000"), "operating")
    lz = {"code": "L-0001", "name": "Head office", "commencement": "2027-01-01", "classification": {"saleLeaseback": m}}
    note = disclosures.sme_slb_note([lz], "2027-01-01", "2027-12-31", "RWF")
    assert note and note["refs"] == "IFRS for SMEs 20.32-20.35"
    text = note["text"][0]
    assert "RWF 110000.00" in text and "an operating lease" in text and "A gain of RWF 10000.00" in text and "excess of the price over fair value" in text
    assert disclosures.sme_slb_note([lz], "2028-01-01", "2028-12-31", "RWF") is None  # only in the year of the sale
