"""An expensed lease that stops qualifying goes onto the balance sheet from that date (IFRS 16.7, 22-26; B7 for a
low-value lease that is sublet): what is expensed stays, and rent paid ahead or still owed moves into the asset."""

import asyncio
from decimal import Decimal
from types import SimpleNamespace

import pytest

from komputy_workers.leases import events, fx
from komputy_workers.leases.common import segment_inputs
from komputy_workers.leases.disclosures import _window
from komputy_workers.leases.domain.engine import compute, exempt_chain_expense

D = Decimal
RATE = "0.08"


def terms(amount="1000", frequency="monthly", timing="advance", start="2026-01-01", end="2026-12-31", **kw):
    return {"commencementDate": start, "endDate": end, "paymentRule": {"amount": amount, "frequency": frequency, "timing": timing}, **kw}


def first(t, exemption="short_term"):
    return SimpleNamespace(id="v1", n=1, event="initial", effective_date=None, terms=t, rate=None, status="approved", reason="", scope_decrease=None,
                           termination_penalty=None, assessment={"exemption": exemption, "exemptionRationale": "short"})


def move(monkeypatch, vs, ev):
    """The version the form's preview builds, with the rulebook's 12 months and a company rate of 8%."""
    async def params(conn, key, on):
        return {"maxTermMonths": 12, "purchaseOptionAllowed": False}

    async def rate(conn, lease, v):
        return {"value": RATE, "source": "curve"}

    monkeypatch.setattr("komputy_workers.leases.rules.params", params)
    monkeypatch.setattr(events, "revised_rate", rate)
    from komputy_workers.leases.common import exemption_of
    return asyncio.run(events.capitalise(None, SimpleNamespace(currency="USD"), vs, ev, 75, exemption_of(vs[-1].assessment)))


def extended(monkeypatch, t, eff, end, **ev):
    vs = [first(t)]
    v, errs = move(monkeypatch, vs, {"event": "term", "effectiveDate": eff, "newEndDate": end, "reason": "Extended", **ev})
    assert not errs
    v.status = "approved"
    return [*vs, v]


def net(js, month=None):
    out: dict[str, D] = {}
    for j in js:
        if month in (None, j["month"]):
            out[j["account"]] = out.get(j["account"], D(0)) + D(j["debit"]) - D(j["credit"])
    return out


def total(rows, col):
    return sum((D(r[col]) for r in rows), D(0))


def balanced(js):
    for m, k in {(j["month"], j["kind"]) for j in js}:
        assert sum(net([j for j in js if j["month"] == m and j["kind"] == k]).values(), D(0)) == 0, (m, k)
    assert all(D(j["debit"]) >= 0 and D(j["credit"]) >= 0 for j in js)


CASES = [("monthly", "advance"), ("monthly", "arrears"), ("quarterly", "advance"), ("quarterly", "arrears"), ("annual", "advance"), ("annual", "arrears")]


@pytest.mark.parametrize(("frequency", "timing"), CASES)
@pytest.mark.parametrize("eff", ["2026-10-01", "2026-08-17", "2026-12-31"])
def test_past_months_stay_and_every_payment_is_expensed_once(monkeypatch, frequency, timing, eff):
    t = terms(frequency=frequency, timing=timing)
    vs = extended(monkeypatch, t, eff, "2028-12-31")
    c = compute(segment_inputs(vs))
    assert c.ok, [k for k in c.checks if not k["ok"]]
    balanced(c.journals)

    # the months before are exactly what they were
    was = [j for j in exempt_chain_expense(segment_inputs(vs[:1])) if j["month"] < eff[:7]]
    assert [(j["month"], j["account"], j["debit"], j["credit"]) for j in c.journals if j["month"] < eff[:7]] == [(j["month"], j["account"], j["debit"], j["credit"]) for j in was]
    # over the whole lease, profit or loss takes exactly the rent: what was expensed, then depreciation and interest
    n = net(c.journals)
    rent = sum((f.amount for f in c.flows), D(0))
    assert n["lease_expense"] + n["depreciation_expense"] + n["interest_expense"] == rent == -n["cash_payable"]
    assert n["lease_liability"] == 0 and n["rou_cost"] + n["rou_accdep"] == 0
    # nothing was on the balance sheet until that day, and there is a row for every month
    assert c.rows[0]["month"] == "2026-01" and c.rows[-1]["month"] == "2028-12" and len(c.rows) == 36
    assert all(r["liabClosing"] == r["rouClosing"] == r["depreciation"] == "0.00" for r in c.rows if r["month"] < eff[:7])
    assert D(next(r for r in c.rows if r["month"] == eff[:7])["additions"]) > 0


def test_the_amounts_match_a_hand_calculation(monkeypatch):
    # 3,000 paid on 1 October for the quarter; the change takes effect on 1 November, 1,000 of it used
    vs = extended(monkeypatch, terms("3000", "quarterly"), "2026-11-01", "2027-12-31")
    c = compute(segment_inputs(vs))
    s = c.segments[0]
    left = sum(D(3000) / D("1.08") ** (D(m) / 12) for m in (2, 5, 8, 11))  # 1 January, April, July and October 2027
    assert abs(s.L0 - left) < D("0.005")
    # straight line by days: 12,000 over 365 days, 304 of them used; 12,000 paid
    ahead = D(12000) - (D(12000) * 304 / 365).quantize(D("0.01"))
    assert s.prepaid == ahead and abs(s.R0 - left - ahead) < D("0.005")
    assert s.to_json()["moved"] is True and s.to_json()["carried"] == f"{ahead:.2f}"
    nov = net([j for j in c.journals if j["kind"] == "initial"])
    assert nov["cash_payable"] == -ahead and nov["lease_liability"] == -s.L0.quantize(D("0.01"))


def test_rent_used_but_not_paid_comes_off_the_asset(monkeypatch):
    vs = extended(monkeypatch, terms("12000", "annual", "arrears"), "2026-07-01", "2027-12-31")
    c = compute(segment_inputs(vs))
    s = c.segments[0]
    assert s.prepaid == -(D(12000) * 181 / 365).quantize(D("0.01")) and s.R0 < s.L0
    assert net([j for j in c.journals if j["kind"] == "initial"])["cash_payable"] == -s.prepaid


def test_it_moves_only_when_it_no_longer_qualifies(monkeypatch):
    vs = [first(terms())]
    go = lambda **ev: move(monkeypatch, vs, {"reason": "because", **ev})  # noqa: E731
    assert go(event="term", effectiveDate="2026-10-01", newEndDate="2027-09-30") is None  # 12 months from the change
    assert go(event="index", effectiveDate="2026-10-01", newAmount="1100") is None
    assert go(event="termination", effectiveDate="2026-10-01") is None
    assert go(event="term", effectiveDate="2026-10-01", newEndDate="2026-08-31") is None  # refused as before
    v, _ = go(event="modification", effectiveDate="2026-10-01", newAmount="900", newEndDate="2028-09-30", scopeDecrease="0.2")
    assert v.n == 2 and v.assessment["exemption"] == "none" and v.assessment["exemptionEnded"]["was"] == "short_term" and v.rate["value"] == RATE
    assert v.scope_decrease is None and vs[0].assessment["exemption"] == "short_term"
    v, _ = go(event="term", effectiveDate="2026-10-01", newEndDate="2028-09-30", rate={"value": "0.11", "source": "override", "reason": "bank quote"})
    assert v.rate["value"] == "0.11"
    low = [first(terms(end="2028-12-31"), "low_value")]
    assert move(monkeypatch, low, {"event": "term", "effectiveDate": "2026-10-01", "newEndDate": "2030-12-31"}) is None


def test_a_later_change_is_remeasured_like_any_lease(monkeypatch):
    vs = extended(monkeypatch, terms(), "2026-10-01", "2028-12-31")
    v, errs = events.event_version(vs, {"event": "term", "effectiveDate": "2027-07-01", "newEndDate": "2029-12-31", "rate": {"value": "0.09"}, "reason": "again"}, 75, "none")
    assert not errs
    v.status = "approved"
    c = compute(segment_inputs([*vs, v]))
    assert c.ok and len(c.segments) == 2 and c.segments[1].liab_before > 0
    v, _ = events.event_version(vs, {"event": "termination", "effectiveDate": "2027-07-01", "terminationPenalty": "0", "reason": "left"}, 75, "none")
    v.status = "approved"
    c = compute(segment_inputs([*vs, v]))
    assert c.ok and c.rows[-1]["rouClosing"] == "0.00"
    balanced(c.journals)


def test_a_running_sublease_keeps_its_income_in_every_month(monkeypatch):
    sub = {"sublessee": "Cafe", "endDate": "2026-12-31", "amount": "400", "frequency": "monthly", "timing": "advance", "share": "0.5"}
    vs = [first(terms())]
    s, errs = events.event_version(vs, {"event": "sublease", "effectiveDate": "2026-04-01", "sublease": sub, "reason": "sublet"}, 75, "short_term")
    assert not errs
    s.status = "approved"
    vs.append(s)
    v, errs = move(monkeypatch, vs, {"event": "term", "effectiveDate": "2026-10-01", "newEndDate": "2028-12-31", "reason": "x"})
    assert not errs
    v.status = "approved"
    c = compute(segment_inputs([*vs, v]))
    assert c.ok, [k for k in c.checks if not k["ok"]]
    balanced(c.journals)
    assert total(c.rows, "subleaseIncome") == total(c.rows, "subleaseOperatingReceipts") == 9 * 400
    assert D(next(r for r in c.rows if r["month"] == "2026-05")["subleaseIncome"]) > 0


@pytest.mark.parametrize("end", ["2028-12-31", "2027-03-31"])
def test_a_low_value_lease_that_is_sublet_moves_and_the_sublease_starts_the_same_day(monkeypatch, end):
    vs = [first(terms(end="2028-12-31"), "low_value")]
    sub = {"sublessee": "Tenant", "endDate": end, "amount": "1100", "frequency": "monthly", "timing": "advance"}
    v, errs = move(monkeypatch, vs, {"event": "sublease", "effectiveDate": "2026-10-01", "sublease": sub, "reason": "sublet"})
    assert not errs and v.terms["subleases"][0]["rate"] == RATE and not v.terms["subleases"][0]["fixed"]
    v.status = "approved"
    c = compute(segment_inputs([*vs, v]))
    assert c.ok, [k for k in c.checks if not k["ok"]]
    balanced(c.journals)
    oct_ = next(r for r in c.rows if r["month"] == "2026-10")
    if v.terms["subleases"][0]["classification"] == "finance":
        assert D(oct_["rouDerecognised"]) == D(oct_["rouAdditions"]) and oct_["rouClosing"] == "0.00" and D(oct_["subleaseAdditions"]) > 0
    else:
        assert D(oct_["rouClosing"]) > 0 and D(oct_["subleaseIncome"]) > 0


def test_in_another_currency(monkeypatch):
    c = compute(segment_inputs(extended(monkeypatch, terms("12000", "annual", "arrears"), "2026-07-01", "2028-12-31")))
    rates = {r["month"]: (D(1300) + 7 * i, D(1297) + 7 * i) for i, r in enumerate(c.rows)}
    last = c.rows[-1]["month"]
    js = fx.translate(c.journals, rates, last, "USD")
    balanced(js)
    n = net(js)
    assert n["lease_liability"] == 0 and abs(n["rou_cost"] + n["rou_accdep"]) <= D("0.05")
    rows = fx.rows_from(js, c.rows, last, rates[last][0])
    assert rows[0]["liabClosing"] == "0.00" and D(rows[6]["additions"]) > 0


def test_the_notes_show_both_halves_of_the_year(monkeypatch):
    vs = extended(monkeypatch, terms("3000", "quarterly"), "2026-11-01", "2027-12-31")
    c = compute(segment_inputs(vs))
    expense = {j["month"]: D(j["debit"]) for j in c.journals if j["account"] == "lease_expense"}
    lz = {"exempt": None, "was": "short_term", "moved": "2026-11-01", "expense": expense, "paid": {"2026-01": D(3000), "2026-04": D(3000), "2026-07": D(3000), "2026-10": D(3000)},
          "rows": c.rows, "assetClass": "property", "rate": D(RATE)}
    w = _window([lz], "2026-01", "2026-12")
    assert w["pl"]["short_term"] == sum(expense.values()) and w["pl"]["exemptPaid"] == 12000
    assert w["rou"]["property"]["additions"] == c.segments[0].R0.quantize(D("0.01")) and w["liab"]["closing"] > 0
    assert w["rou"]["property"]["depreciation"] > 0


@pytest.mark.parametrize("share", ["1", "0.4"])
def test_all_of_the_space_can_be_sublet_on_a_finance_sublease(monkeypatch, share):
    from komputy_workers.leases.common import validate_version

    async def params(conn, key, on):
        return {"maxTermMonths": 12, "purchaseOptionAllowed": False}

    async def entity(conn, *a):
        return SimpleNamespace(currency="USD")

    monkeypatch.setattr("komputy_workers.leases.rules.params", params)
    monkeypatch.setattr("komputy_workers.leases.common.entity_of", entity)
    lease = SimpleNamespace(currency="USD", tenant_id="t", id="l", name="Shop", counterparty_id="c", asset_class="property")
    vs = [first(terms(end="2028-12-31"), "none")]
    vs[0].rate = {"value": RATE}
    sub = {"sublessee": "Tenant", "endDate": "2028-12-31", "amount": "1100", "frequency": "monthly", "timing": "advance", "share": share}
    v, errs = events.event_version(vs, {"event": "sublease", "effectiveDate": "2026-10-01", "sublease": sub, "reason": "sublet"}, 75, "none")
    assert not errs and v.scope_decrease == D(share)
    assert "scopeDecrease" not in asyncio.run(validate_version(None, lease, v, vs))
    # giving back all of the space is ending the lease, not changing it
    m, _ = events.event_version(vs, {"event": "modification", "effectiveDate": "2026-10-01", "scopeDecrease": "1", "rate": {"value": RATE}, "reason": "x"}, 75, "none")
    assert "scopeDecrease" in asyncio.run(validate_version(None, lease, m, vs))
