"""Foreign currency leases: IAS 21.16, 21-23 and 28 applied to the engine's journals."""

from decimal import Decimal

import pytest

from komputy_workers.leases import fx
from komputy_workers.leases.domain.engine import compute

D = Decimal


def _terms(start: str, end: str, amount: str, restoration: str = "0") -> dict:
    return {
        "commencementDate": start, "endDate": end, "manualLines": [], "nonLeasePerPayment": "0", "separateNonLease": True,
        "prepaidBeforeCommencement": "0", "initialDirectCosts": "0", "incentivesReceived": "0", "restorationEstimate": restoration,
        "paymentRule": {"amount": amount, "frequency": "monthly", "timing": "arrears", "rentFreeMonths": 0, "escalation": {"type": "none"}},
    }


def _lease(restoration: str = "0"):
    t = _terms("2026-01-01", "2028-12-31", "1000", restoration)
    return compute([{"start": t["commencementDate"], "terms": t, "rate": "0.06", "event": "initial"}])


def _months(n: int, start: str = "2026-01") -> list[str]:
    y, m, out = int(start[:4]), int(start[5:]), []
    for _ in range(n):
        out.append(f"{y}-{m:02d}")
        y, m = (y + 1, 1) if m == 12 else (y, m + 1)
    return out


def _bal(lines: list[dict], *accounts: str) -> Decimal:
    return sum((D(j["debit"]) - D(j["credit"]) for j in lines if j["account"] in accounts), D(0))


def test_constant_rate_is_the_lease_currency_times_the_rate():
    c = _lease()
    rates = {m: (D("1300"), D("1300")) for m in _months(36)}
    out = fx.translate(c.journals, rates, "2026-12", "USD")
    fc = [j for j in c.journals if j["month"] <= "2026-12"]
    assert abs(_bal(out, "lease_liability") - _bal(fc, "lease_liability") * 1300) < D("0.05")
    assert abs(_bal(out, "rou_cost", "rou_accdep") - _bal(fc, "rou_cost", "rou_accdep") * 1300) < D("0.05")
    assert abs(_bal(out, fx.FX_ACCOUNT)) < D("0.05")  # only rounding cents
    assert _bal(out, *{j["account"] for j in out}) == 0  # every entry balances


def test_moving_rate_liability_at_closing_asset_at_historical():
    c = _lease(restoration="5000")
    ms = _months(36)
    rates = {m: (D(1300 + 10 * (i + 1)), D(1300 + 10 * i + 5)) for i, m in enumerate(ms)}
    out = fx.translate(c.journals, rates, "2026-06", "USD")
    fc = [j for j in c.journals if j["month"] <= "2026-06"]
    closing = rates["2026-06"][0]
    # IAS 21.23(a): monetary items at the closing rate, to the cent
    assert _bal(out, "lease_liability") == round(_bal(fc, "lease_liability") * closing, 2)
    assert _bal(out, "restoration_provision") == round(_bal(fc, "restoration_provision") * closing, 2)
    # IAS 21.23(b): the right-of-use asset stays at the rate on the day it was recognised (January's average)
    hist = rates["2026-01"][1]
    assert abs(_bal(out, "rou_cost", "rou_accdep") - _bal(fc, "rou_cost", "rou_accdep") * hist) < D("0.10")
    assert abs(_bal(out, "rou_cost") - _bal(fc, "rou_cost") * hist) < D("0.01")
    # the dollar strengthened, so the liability grew: an exchange loss (IAS 21.28)
    assert _bal(out, fx.FX_ACCOUNT) > 0
    assert _bal(out, *{j["account"] for j in out}) == 0


def test_rows_for_the_notes_roll_forward():
    c = _lease()
    ms = _months(36)
    rates = {m: (D(1300 + 10 * (i + 1)), D(1300 + 10 * i + 5)) for i, m in enumerate(ms)}
    out = fx.translate(c.journals, rates, "2026-12", "USD")
    rows = fx.rows_from(out, c.rows, "2026-12", rates["2026-12"][0])
    assert len(rows) == len(c.rows)
    for r in rows:
        if r["month"] > "2026-12":
            break
        moved = D(r["liabOpening"]) + D(r["additions"]) + D(r["interest"]) - D(r["payments"]) + D(r["fxDiff"])
        assert moved == D(r["liabClosing"]), r["month"]
    dec = next(r for r in rows if r["month"] == "2026-12")
    fc_dec = next(r for r in c.rows if r["month"] == "2026-12")
    assert D(dec["liabClosing"]) == round(D(fc_dec["liabClosing"]) * rates["2026-12"][0], 2)
    later = next(r for r in rows if r["month"] == "2027-03")
    assert D(later["payments"]) == round(D("1000") * rates["2026-12"][0], 2)


def test_missing_rate_names_the_month():
    c = _lease()
    with pytest.raises(fx.MissingRate, match="No USD exchange rate for 2026-02"):
        fx.translate(c.journals, {"2026-01": (D(1), D(1))}, "2026-03", "USD")


def test_rates_of():
    assert fx.rates_of({"rates": [{"currency": "usd", "month": "2026-01", "closing": "1300", "average": "1290"}, {"bad": 1}]}) == {
        "USD": {"2026-01": (D("1300"), D("1290"))}}


def test_notes_show_exchange_differences_and_the_policy():
    from komputy_workers.leases.disclosures import build

    c = _lease()
    ms = _months(36)
    rates = {m: (D(1300 + 10 * (i + 1)), D(1300 + 10 * i + 5)) for i, m in enumerate(ms)}
    rows = fx.rows_from(fx.translate(c.journals, rates, "2026-12", "USD"), c.rows, "2026-12", rates["2026-12"][0])
    lz = {"code": "U1", "name": "Nairobi office", "assetClass": "property", "currency": "RWF", "fxFrom": "USD", "exempt": None, "rows": rows,
          "expense": {}, "rate": D("0.06"), "commencement": "2026-01-01", "options": [], "indexLinked": False}
    pack = build([lz], "2026-12", 1, "RWF", {}, [])
    assert pack["warnings"] == []
    liab = next(n for n in pack["notes"] if n["id"] == "liabilities")["tables"][0]["rows"]
    labels = [r["label"] for r in liab]
    assert "Exchange differences" in labels
    vals = {r["label"]: D(r["values"][0]) for r in liab}
    assert vals["Opening"] + vals["New leases"] + vals["Interest"] + vals["Lease payments"] + vals["Exchange differences"] == vals["Closing"]
    pl = {r["label"]: r["values"][0] for r in next(n for n in pack["notes"] if n["id"] == "pl")["tables"][0]["rows"]}
    assert D(pl["Exchange differences on leases"]) > 0
    assert any("Leases in USD are measured in that currency and translated into RWF" in t for t in next(n for n in pack["notes"] if n["id"] == "policy")["text"])


def test_realised_differences_on_payment_reach_profit_or_loss():
    """IAS 21.28: rent paid in RWF at a rate other than the month's average; the posted difference is in profit or loss."""
    from komputy_workers.leases.disclosures import build

    c = _lease()
    ms = _months(36)
    rates = {m: (D(1300 + 10 * (i + 1)), D(1300 + 10 * i + 5)) for i, m in enumerate(ms)}
    rows = fx.rows_from(fx.translate(c.journals, rates, "2026-12", "USD"), c.rows, "2026-12", rates["2026-12"][0])
    base = {"code": "U1", "name": "Nairobi office", "assetClass": "property", "currency": "RWF", "fxFrom": "USD", "exempt": None, "rows": rows,
            "expense": {}, "rate": D("0.06"), "commencement": "2026-01-01", "options": [], "indexLinked": False}

    def fx_pl(lz):
        pack = build([lz], "2026-12", 1, "RWF", {}, [])
        return D(next(r for r in next(n for n in pack["notes"] if n["id"] == "pl")["tables"][0]["rows"] if r["label"] == "Exchange differences on leases")["values"][0])

    without = fx_pl(base)
    with_paid = fx_pl({**base, "fxPaid": {"2026-03": D("11600"), "2026-07": D("-8400"), "2025-12": D("999")}})
    assert with_paid - without == D("3200.00")  # 11,600 loss and 8,400 gain in the year; the prior-year one stays out


def _remeasured(new_amount: str):
    """USD 1,000 a month for three years; from 2027 the rent changes (an index event, same rate)."""
    t0 = _terms("2026-01-01", "2028-12-31", "1000")
    t1 = {**t0, "paymentRule": {**t0["paymentRule"], "amount": new_amount}}
    return compute([
        {"start": "2026-01-01", "terms": t0, "rate": "0.06", "event": "initial"},
        {"start": "2027-01-01", "terms": t1, "rate": "0.06", "event": "index"},
    ])


def _rising(ms: list[str], step: int = 10):
    return {m: (D(1300 + step * (i + 1)), D(1300 + step * i + 5)) for i, m in enumerate(ms)}


def test_a_remeasurement_moves_the_asset_at_its_own_rate_up_or_down():
    """IFRS 16.39 with IAS 21.21: the asset changes by the liability's change at the rate of the remeasurement, and
    a decrease is no different from an increase. No exchange difference comes from the asset."""
    rates = _rising(_months(36))
    jan = rates["2027-01"][1]
    for amount in ("1200", "800"):
        c = _remeasured(amount)
        out = fx.translate(c.journals, rates, "2027-01", "USD")
        fc = [j for j in c.journals if j["month"] == "2027-01" and j["kind"] == "remeasurement"]
        tr = [j for j in out if j["month"] == "2027-01" and j["kind"] == "remeasurement"]
        assert _bal(fc, "rou_cost") != 0
        assert _bal(tr, "rou_cost") == round(_bal(fc, "rou_cost") * jan, 2)
        assert _bal(tr, "lease_liability") == -_bal(tr, "rou_cost")
        assert _bal(tr, "modification_gain_loss") == 0
        assert _bal(out, *{j["account"] for j in out}) == 0


def test_a_decrease_never_takes_the_asset_below_zero_in_your_currency():
    """The rate has doubled since the asset was recognised: a large cut would take it below zero at the new rate.
    It stops at zero and the rest is a gain with the remeasurement (IFRS 16.39)."""
    ms = _months(36)
    rates = {m: ((D(1300), D(1300)) if m < "2027-01" else (D(2600), D(2600))) for m in ms}
    c = _remeasured("100")
    out = fx.translate(c.journals, rates, "2027-03", "USD")
    upto = lambda m: [j for j in out if j["month"] <= m]  # noqa: E731
    assert _bal(upto("2027-01"), "rou_cost", "rou_accdep") == 0
    assert _bal(upto("2027-03"), "rou_cost", "rou_accdep") == 0  # nothing left to depreciate in your currency
    tr = [j for j in out if j["month"] == "2027-01" and j["kind"] == "remeasurement"]
    assert _bal(tr, "modification_gain_loss") < 0  # a gain
    assert _bal(out, *{j["account"] for j in out}) == 0
