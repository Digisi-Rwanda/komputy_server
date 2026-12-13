"""Sale and leaseback of an asset whose rent is in another currency: IAS 21.21-23 and 28 with IFRS 16.98-103 (and
IFRS for SMEs 20.34). Proceeds and fair value are in the lease currency, the carrying amount in the functional one."""

from datetime import date
from decimal import Decimal
from types import SimpleNamespace

import pytest

from komputy_workers.leases import fx, rules, sme
from komputy_workers.leases.domain.engine import compute

D = Decimal


def _terms(start: str, end: str, amount: str, frequency: str = "annual", **sale) -> dict:
    return {
        "commencementDate": start, "endDate": end, "manualLines": [], "nonLeasePerPayment": "0", "separateNonLease": True,
        "prepaidBeforeCommencement": "0", "initialDirectCosts": "0", "incentivesReceived": "0", "restorationEstimate": "0",
        "paymentRule": {"amount": amount, "frequency": frequency, "timing": "arrears", "rentFreeMonths": 0, "escalation": {"type": "none"}},
        "saleLeaseback": {"isSale": True, **sale},
    }


def _months(start: str, n: int) -> list[str]:
    y, m, out = int(start[:4]), int(start[5:]), []
    for _ in range(n):
        out.append(f"{y}-{m:02d}")
        y, m = (y + 1, 1) if m == 12 else (y, m + 1)
    return out


def _bal(lines: list[dict], account: str, kind: str | None = None) -> D:
    return sum((D(j["debit"]) - D(j["credit"]) for j in lines if j["account"] == account and (kind is None or j["kind"] == kind)), D(0))


# IE11 Example 24 in USD, for a company keeping its books in RWF: the building is carried at 1,250,000,000 RWF
EX24 = {"carryingAmount": "1250000000", "carryingRate": "1300", "fairValue": "1800000", "proceeds": "2000000"}


def test_the_carrying_amount_converts_at_the_rate_on_the_date_of_sale():
    t = _terms("2026-01-01", "2043-12-31", "120000", **EX24)
    c = compute([{"start": t["commencementDate"], "terms": t, "rate": "0.045", "event": "initial"}], "periodic")
    assert c.ok, [k for k in c.checks if not k["ok"]]
    s = c.segments[0].slb
    assert s is not None and abs(s.carrying - D("961538.46")) < D("0.01")  # 1,250,000,000 / 1,300
    assert s.to_json()["carryingFunctional"] == "1250000000.00"
    # IFRS 16.100(a): the right-of-use asset is the leaseback's share of the carrying amount, in USD
    assert abs(D(s.to_json()["rou"]) - D("961538.46") * s.rights / s.fair_value) < D("0.01")
    sale = next(j for j in c.journals if j["account"] == "slb_asset")
    assert sale["functional"] == "-1250000000.00"


def test_translated_the_asset_leaves_at_its_book_value_and_the_gain_takes_the_difference():
    t = _terms("2026-01-01", "2043-12-31", "120000", **EX24)
    c = compute([{"start": t["commencementDate"], "terms": t, "rate": "0.045", "event": "initial"}], "periodic")
    ms = _months("2026-01", 216)
    rates = {m: (D(1300) + D(i), D(1300) + D(i) - D("0.5")) for i, m in enumerate(ms)}
    rates["2026-01"] = (D("1301"), D("1300"))
    tr = fx.translate(c.journals, rates, "2027-12", "USD")
    initial = [j for j in tr if j["kind"] == "initial"]
    assert _bal(initial, "slb_asset") == D("-1250000000.00")  # exactly as it was on the books
    assert sum((D(j["debit"]) - D(j["credit"]) for j in initial), D(0)) == 0
    # the gain: what the other lines come to at January's average rate, less the book value
    others = sum((_bal(initial, a) for a in ("cash_payable", "rou_cost", "lease_liability", "slb_financing")), D(0))
    assert _bal(initial, "slb_gain") == -(others - D("1250000000.00"))
    # the buyer's financing is monetary: at each month-end it stands at the closing rate (IAS 21.23(a))
    fin_fc = -_bal([j for j in c.journals if j["month"] <= "2027-12"], "slb_financing")
    assert -_bal(tr, "slb_financing") == (fin_fc * rates["2027-12"][0]).quantize(D("0.01"))
    assert all(sum((D(j["debit"]) - D(j["credit"]) for j in tr if j["month"] == m), D(0)) == 0 for m in ms[:24])


def test_the_notes_roll_the_financing_forward_in_the_functional_currency():
    t = _terms("2026-01-01", "2043-12-31", "120000", **EX24)
    c = compute([{"start": t["commencementDate"], "terms": t, "rate": "0.045", "event": "initial"}], "periodic")
    ms = _months("2026-01", 216)
    rates = {m: (D(1300) + D(2 * i), D(1300) + D(2 * i) - D(1)) for i, m in enumerate(ms)}
    rows = fx.rows_from(fx.translate(c.journals, rates, "2027-12", "USD"), c.rows, "2027-12", rates["2027-12"][0])
    opening = D(0)
    for r in (r for r in rows if r["month"] <= "2027-12"):
        assert opening + D(r["slbAdditions"]) + D(r["slbInterest"]) - D(r["slbPayments"]) + D(r["slbFxDiff"]) == D(r["slbClosing"])
        opening = D(r["slbClosing"])
    assert D(rows[0]["slbGain"]) != 0 and D(rows[0]["slbAdditions"]) > 0


def test_same_currency_is_unchanged():
    t = _terms("2026-01-01", "2043-12-31", "120000", carryingAmount="1000000", fairValue="1800000", proceeds="2000000")
    c = compute([{"start": t["commencementDate"], "terms": t, "rate": "0.045", "event": "initial"}], "periodic")
    assert "carryingFunctional" not in c.segments[0].slb.to_json()
    assert all("functional" not in j for j in c.journals)


# IFRS for SMEs: Module 20 Example 62 in USD, books in RWF: the building carried at 110,500,000 RWF (85,000 x 1,300)
@pytest.fixture
def _guide(monkeypatch: pytest.MonkeyPatch) -> None:
    async def params(_conn, key, _on):
        return dict(sme.GUIDE)

    monkeypatch.setattr(rules, "params", params)


@pytest.mark.asyncio
@pytest.mark.usefixtures("_guide")
async def test_smes_deferred_gain_is_released_at_the_rate_it_was_deferred_at():
    t = _terms("2027-01-01", "2029-12-31", "9500", carryingAmount="110500000", carryingRate="1300", fairValue="95000", proceeds="110000")
    v = SimpleNamespace(terms=t, event="initial", effective_date=date(2027, 1, 1), rate={"value": "0.05"}, assessment={"exemption": "none"},
                        scope_decrease=None, termination_penalty=None)
    b = await sme.sme_books(None, [v], SimpleNamespace(decision="operating", facts={}), "periodic")
    m = b["classification"]["saleLeaseback"]
    assert (m["carryingAmount"], m["recognised"], m["deferredGain"], m["carryingFunctional"]) == ("85000.00", "10000.00", "15000.00", "110500000.00")
    ms = _months("2027-01", 36)
    rates = {mk: (D(1300) + D(5 * i), D(1300) + D(5 * i)) for i, mk in enumerate(ms)}
    tr = fx.translate(b["journals"], rates, "2029-12", "USD")
    assert _bal(tr, "slb_asset") == D("-110500000.00")
    assert _bal(tr, "slb_deferred_gain") == 0  # deferred at January's rate and released at it, to the franc
    deferred_fn = -_bal([j for j in tr if j["date"] == "2027-01-01"], "slb_deferred_gain")
    assert deferred_fn == D("15000") * D("1300")
    released = sum((D(j["debit"]) for j in tr if j["account"] == "slb_deferred_gain"), D(0))
    assert released == deferred_fn


def test_the_sale_is_translated_at_the_rate_on_its_date_not_the_months_average():
    """IAS 21.21: the user gave the rate on the date of sale, so the sale's lines use it, not January's average. Then the
    right-of-use asset is exactly the retained share of the carrying amount in RWF (IFRS 16.100(a)), and the gain is the
    gain in USD at that rate. Found in the local walk-through: at the average the asset came out 127 too low."""
    t = _terms("2026-01-01", "2043-12-31", "120000", **EX24)
    c = compute([{"start": t["commencementDate"], "terms": t, "rate": "0.045", "event": "initial"}], "periodic")
    ms = _months("2026-01", 216)
    rates = {m: (D(1290) + D(i), D(1290) + D(i) - D("0.5")) for i, m in enumerate(ms)}  # January's average 1289.5, sale at 1300
    tr = fx.translate(c.journals, rates, "2026-12", "USD")
    initial = [j for j in tr if j["kind"] == "initial"]
    s = c.segments[0].slb
    assert s is not None
    rou_fn = (D("1250000000") * s.rights / s.fair_value).quantize(D("0.01"))
    assert abs(_bal(initial, "rou_cost") - rou_fn) <= D("0.01") * D(1300)  # within a USD cent of rounding, at the rate
    assert abs(-_bal(initial, "slb_gain") - D(s.to_json()["gain"]) * D(1300)) <= D("0.01") * D(1300)
    assert _bal(initial, "slb_asset") == D("-1250000000.00")
    assert sum((D(j["debit"]) - D(j["credit"]) for j in initial), D(0)) == 0
    # depreciation runs at the asset's historical rate, the sale-date rate
    dep = next(j for j in tr if j["account"] == "depreciation_expense" and j["month"] == "2026-01")
    dep_fc = next(j for j in c.journals if j["account"] == "depreciation_expense" and j["month"] == "2026-01")
    assert abs(D(dep["debit"]) - D(dep_fc["debit"]) * D(1300)) <= D("0.01")
