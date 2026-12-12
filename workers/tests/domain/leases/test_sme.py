"""IFRS for SMEs Section 20: classification from the 20.5 situations, and how each class is booked."""

from datetime import date
from decimal import Decimal
from types import SimpleNamespace

import pytest

from komputy_workers.leases import rules, sme
from komputy_workers.leases.common import segment_inputs
from komputy_workers.leases.domain.engine import build_cash_flows, compute, pv_at


def _terms(start: str, end: str, amount: str) -> dict:
    return {
        "commencementDate": start, "endDate": end, "manualLines": [], "nonLeasePerPayment": "0", "separateNonLease": True,
        "prepaidBeforeCommencement": "0", "initialDirectCosts": "0", "incentivesReceived": "0", "restorationEstimate": "0",
        "paymentRule": {"amount": amount, "frequency": "monthly", "timing": "arrears", "rentFreeMonths": 0, "escalation": {"type": "none"}},
    }


def _v(terms: dict, event: str = "initial", eff: str | None = None, assessment: dict | None = None) -> SimpleNamespace:
    return SimpleNamespace(terms=terms, event=event, effective_date=date.fromisoformat(eff or terms["commencementDate"]), rate={"value": "0.10"},
                           assessment=assessment or {"exemption": "none"}, scope_decrease=None, termination_penalty=None)


def _row(decision=None, **facts) -> SimpleNamespace:
    return SimpleNamespace(decision=decision, facts=facts)


FIVE = _terms("2027-01-01", "2031-12-31", "1000")


def test_suggestion_follows_20_5() -> None:
    first, pv = _v(FIVE), Decimal("47000")
    cls, why = sme.suggest(first, pv, {})
    assert cls == "operating" and "economic life and fair value" in why[0]
    assert sme.suggest(first, pv, {"transfersOwnership": True})[0] == "finance"
    assert sme.suggest(first, pv, {"economicLifeYears": 6})[0] == "finance"  # 5 of 6 years
    assert sme.suggest(first, pv, {"economicLifeYears": 40})[0] == "operating"
    assert sme.suggest(first, pv, {"fairValue": "50000"})[0] == "finance"  # 94%
    assert sme.suggest(first, pv, {"fairValue": "80000"})[0] == "operating"
    assert sme.suggest(first, pv, {"economicLifeYears": 6}, {"majorPartPct": 90})[0] == "operating"  # the rulebook's guide changed
    po = _v(FIVE, assessment={"exemption": "none", "purchaseOption": {"exists": True, "reasonablyCertain": True}})
    assert sme.suggest(po, pv, {})[0] == "finance"
    assert sme.suggest(_v(FIVE, assessment={"exemption": "short_term"}), pv, {"transfersOwnership": True})[0] == "operating"
    c = sme.classify(first, pv, _row("finance"))
    assert c["class"] == "finance" and c["suggested"] == "operating" and c["decided"]


def test_fair_value_caps_the_liability() -> None:
    fv = Decimal("40000")
    r = sme.fair_value_rate(FIVE, Decimal("0.10"), fv, "periodic")
    assert r is not None and r > Decimal("0.10")
    pv = pv_at(build_cash_flows(FIVE), "2027-01-01", r, "2027-01-01", "periodic")
    assert abs(pv - fv) < Decimal("0.05")
    assert sme.fair_value_rate(FIVE, Decimal("0.10"), Decimal("90000"), "periodic") is None


@pytest.fixture(autouse=True)
def _guide(monkeypatch: pytest.MonkeyPatch) -> None:
    async def params(_conn, key, _on):
        return dict(sme.GUIDE) if key == "sme_lease_classification" else {}

    monkeypatch.setattr(rules, "params", params)


@pytest.mark.asyncio
async def test_finance_lease_expenses_index_increases() -> None:
    cpi = _v({**FIVE, "paymentRule": {**FIVE["paymentRule"], "amount": "1100"}}, "index", "2028-01-01")
    chain = [_v(FIVE), cpi]
    b = await sme.sme_books(None, chain, _row(transfersOwnership=True), "periodic")
    assert b["treatment"] == "capitalised" and b["classification"]["class"] == "finance"
    plain = compute(segment_inputs([chain[0]]), "periodic")
    assert [r["liabClosing"] for r in b["rows"]] == [r["liabClosing"] for r in plain.rows]  # no remeasurement
    rent = {r["month"]: Decimal(r["contingentRent"]) for r in b["rows"] if r.get("contingentRent")}
    assert len(rent) == 48 and set(rent.values()) == {Decimal("100.00")}  # 2028-2031, 100 a month more
    extra = [j for j in b["journals"] if j.get("memo", "").startswith("Contingent rent") and j["account"] == "lease_expense"]
    assert sum(Decimal(j["debit"]) for j in extra) == Decimal("4800.00")


@pytest.mark.asyncio
async def test_operating_lease_is_expensed() -> None:
    stepped = {**FIVE, "paymentRule": {**FIVE["paymentRule"], "escalation": {"type": "fixed_pct", "pct": "0.05", "everyMonths": 12}}}
    b = await sme.sme_books(None, [_v(stepped)], None, "periodic")
    assert b["treatment"] == "operating" and b["rows"] == []
    exp = {}
    for j in b["journals"]:
        if j["account"] == "lease_expense":
            exp[j["month"]] = exp.get(j["month"], 0) + Decimal(j["debit"]) - Decimal(j["credit"])
    total = sum(f.amount for f in build_cash_flows(stepped))
    assert abs(sum(exp.values()) - total) < Decimal("0.05")
    assert abs(exp["2027-03"] - exp["2031-03"]) < Decimal("0.05")  # straight line: same in year 1 and year 5
    paid = await sme.sme_books(None, [_v(stepped)], _row(inflationLinked=True), "periodic")
    assert paid["treatment"] == "operating_as_paid"
    exp2 = {j["month"]: Decimal(j["debit"]) for j in paid["journals"] if j["account"] == "lease_expense"}
    assert exp2["2027-03"] < exp2["2031-03"]  # 20.15(b): follows the inflation steps
