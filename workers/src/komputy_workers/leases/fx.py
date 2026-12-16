"""Foreign currency leases: IAS 21 translation of a lease's journals into the entity's functional currency.

The engine works in the lease's own currency. At month-end each journal line is translated:
- transactions in the month (the start, interest, payments, remeasurements, provision unwinding) at the month's
  average rate, which IAS 21.22 allows when rates don't fluctuate significantly; a line that carries its own "spot"
  rate (a sale and leaseback, whose rate on the date of sale the user gave) is translated at that rate (IAS 21.21),
  so the right-of-use asset is exactly the retained share of the carrying amount in the functional currency;
- the right-of-use asset is non-monetary at historical cost (IAS 21.23(b)), so its depreciation and any
  derecognition use the rate at which it was recognised: its carrying amount in the functional currency over its
  carrying amount in the lease currency; a remeasurement adjusts it at the rate of the remeasurement, down as well as
  up (IFRS 16.39 with IAS 21.21), so its historical rate becomes a blend of the layers;
- the lease liability and the restoration provision are monetary (IAS 21.16), so at each month-end they are
  retranslated at the closing rate (IAS 21.23(a)) and the difference goes to profit or loss (IAS 21.28); so are a
  sublease's net investment (a receivable) and its accrued rent. Passing the asset to a finance sublease derecognises
  it at its historical rate, and the sublease's gain or loss takes the difference.

Rates are functional currency units per one unit of the lease currency, from the approved "fx" setup version:
{source, rates: [{currency, month: "YYYY-MM", closing, average}]}.
"""

from __future__ import annotations

from collections import defaultdict
from decimal import Decimal
from typing import Any

from komputy_workers.leases.domain.dates import add_months, month_key
from komputy_workers.leases.domain.engine import ZERO, D, r2, s2

MONETARY = ("lease_liability", "restoration_provision", "slb_financing", "sublease_receivable", "sublease_accrued")  # financing and receivables are financial items
HISTORICAL = ("rou_accdep", "depreciation_expense", "impairment_loss")
DEFERRED = ("slb_deferred_gain", "slb_deferred_loss")  # IFRS for SMEs: deferred income, non-monetary, released as recognised
FX_ACCOUNT = "fx_gain_loss"
Rates = dict[str, tuple[Decimal, Decimal]]  # month -> (closing, average)


class MissingRate(Exception):
    def __init__(self, currency: str, month: str) -> None:
        super().__init__(f"No {currency} exchange rate for {month}.")
        self.currency, self.month = currency, month


def rates_of(data: dict[str, Any] | None) -> dict[str, Rates]:
    """{currency: {month: (closing, average)}} from an fx setup version's data."""
    out: dict[str, Rates] = defaultdict(dict)
    for r in (data or {}).get("rates") or []:
        try:
            out[str(r["currency"]).upper()][str(r["month"])] = (D(r["closing"]), D(r["average"]))
        except (KeyError, TypeError):
            continue
    return dict(out)


def _rate(j: dict[str, Any], average: Decimal) -> Decimal:
    """A transaction's rate: its own spot rate when it carries one (the date of a sale and leaseback), else the month's average."""
    return D(j["spot"]) if j.get("spot") not in (None, "") else average


def _rou_decrease(signed: Decimal, rate: Decimal, fc: dict[str, Decimal], fn: dict[str, Decimal]) -> Decimal:
    """A remeasurement that lowers the liability lowers the right-of-use asset by the same amount (IFRS 16.39). It is a
    transaction on its date (IAS 21.21), so in the functional currency the asset falls by the liability's change at
    that rate, as an increase rises at it; reducing it at its historical rate would turn the gap into an exchange
    difference on a non-monetary item. The asset never goes below zero in the functional currency, and when the
    remeasurement takes it to zero in the lease currency it leaves at exactly its functional amount: either way the
    rest goes to profit or loss with the remeasurement."""
    carrying = fn["rou_cost"] + fn["rou_accdep"]
    if fc["rou_cost"] + fc["rou_accdep"] + signed <= 0:
        return -carrying
    return max(r2(signed * rate), -max(carrying, ZERO))


def _signed(j: dict[str, Any]) -> Decimal:
    return D(j["debit"]) - D(j["credit"])


def _line(base: dict[str, Any], account: str, signed: Decimal) -> dict[str, Any]:
    return {**base, "account": account, "debit": s2(signed if signed > 0 else ZERO), "credit": s2(-signed if signed < 0 else ZERO)}


def translate(journals: list[dict[str, Any]], rates: Rates, through: str, currency: str = "") -> list[dict[str, Any]]:
    """The lease's journals through month `through`, in the functional currency, with a monthly exchange difference."""
    by_month: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for j in journals:
        if j["month"] <= through:
            by_month[j["month"]].append(j)
    fc: dict[str, Decimal] = defaultdict(lambda: ZERO)
    fn: dict[str, Decimal] = defaultdict(lambda: ZERO)
    out: list[dict[str, Any]] = []
    for m in sorted(by_month):
        if m not in rates:
            raise MissingRate(currency, m)
        closing, average = rates[m]
        lines = by_month[m]
        # the right-of-use asset's historical rate: what it stands at in each currency, with this month's additions
        added = sum((D(j["debit"]) for j in lines if j["account"] == "rou_cost"), ZERO)
        rou_fc = fc["rou_cost"] + fc["rou_accdep"] + added
        rou_fn = fn["rou_cost"] + fn["rou_accdep"] + sum((D(j["debit"]) * _rate(j, average) for j in lines if j["account"] == "rou_cost"), ZERO)
        hist = rou_fn / rou_fc if rou_fc > 0 else average
        entries: dict[str, list[dict[str, Any]]] = defaultdict(list)
        for j in lines:
            entries[j["kind"]].append(j)
        for kind, group in entries.items():
            tl = []
            if kind == "impairment" and all(j.get("functional") not in (None, "") for j in group):
                # measured in the functional currency; written off entirely, the asset leaves at exactly what is left of it
                gone = fc["rou_cost"] + fc["rou_accdep"] + sum((_signed(j) for j in group if j["account"] == "rou_accdep"), ZERO) <= 0
                for j in group:
                    amount = (fn["rou_cost"] + fn["rou_accdep"]) if gone else abs(D(j["functional"]))
                    tl.append(_line(j, j["account"], amount if _signed(j) > 0 else -amount))
                group_left: list[dict[str, Any]] = []
            else:
                group_left = group
            for j in group_left:
                acc, signed = j["account"], _signed(j)
                if j.get("functional") not in (None, ""):  # carried at its amount in the functional currency (the asset sold)
                    tl.append(_line(j, acc, D(j["functional"])))
                elif acc in DEFERRED and fc[acc] and (signed > 0) != (fc[acc] > 0):  # a release, at the rate it was deferred at
                    tl.append(_line(j, acc, r2(fn[acc] * signed / fc[acc])))
                elif acc == "rou_cost" and kind == "remeasurement" and signed < 0:
                    tl.append(_line(j, acc, _rou_decrease(signed, _rate(j, average), fc, fn)))
                else:
                    rate = hist if acc in HISTORICAL or (acc == "rou_cost" and D(j["credit"]) > 0) else _rate(j, average)
                    tl.append(_line(j, acc, r2(signed * rate)))
            imbalance = sum((_signed(x) for x in tl), ZERO)
            if imbalance:
                # a derecognition's gain or loss absorbs the gap between the historical and the current rate;
                # anywhere else it is a rounding cent, which the liability takes and the closing rate trues up
                pick = next((x for x in tl if x["account"] in ("modification_gain_loss", "slb_gain", "sublease_gain_loss")), None)
                if pick is None and kind in ("derecognition", "remeasurement"):  # the asset's floor at zero (IFRS 16.39)
                    pick = _line(group[0], "modification_gain_loss", ZERO)
                    tl.append(pick)
                if pick is None and kind == "initial" and any(x["account"] in DEFERRED for x in tl):  # it goes onto the balance sheet with what was still deferred
                    pick = next((x for x in tl if x["account"] == "rou_cost"), None)
                if pick is None and kind == "slb_release":  # an exempt leaseback: the deferral leaves at its own rate, the rent takes the rest
                    pick = next((x for x in tl if x["account"] == "lease_expense"), None)
                if pick is None:
                    pick = next((x for x in tl if x["account"] in MONETARY), None) or max(tl, key=lambda x: abs(_signed(x)))
                i = tl.index(pick)
                tl[i] = _line(pick, pick["account"], _signed(pick) - imbalance)
            for j in group:
                fc[j["account"]] += _signed(j)
            for x in tl:
                fn[x["account"]] += _signed(x)
            out += [x for x in tl if _signed(x)]
        base = {"month": m, "date": lines[0]["date"], "kind": "fx", "memo": "Exchange difference (IAS 21.28)"}
        for acc in MONETARY:
            diff = r2(fc[acc] * closing) - fn[acc]
            if diff:
                out += [_line(base, acc, diff), _line(base, FX_ACCOUNT, -diff)]
                fn[acc] += diff
    return out


def asset_rate(journals: list[dict[str, Any]], rates: Rates, month: str, currency: str = "") -> Decimal:
    """The functional currency in the books for each unit of the right-of-use asset in the lease's currency: its
    historical rate, which depreciation and impairment leave as it is. From the month before when `month` has no rate yet
    (an asset that only comes on in `month` needs it). 0 when nothing is left of the asset."""
    net = [j for j in journals if j["account"] in ("rou_cost", "rou_accdep")]
    first = min((j["month"] for j in net), default="")
    for m in (month, month_key(add_months(f"{month}-01", -1))):
        if not first or m < first or (m == month and m not in rates and first < m):
            continue
        fc = sum((_signed(j) for j in net if j["month"] <= m), ZERO)
        if fc > 0:
            return sum((_signed(j) for j in translate(journals, rates, m, currency) if j["account"] in ("rou_cost", "rou_accdep")), ZERO) / fc
    return ZERO


def rows_from(journals: list[dict[str, Any]], rows: list[dict[str, Any]], through: str, closing: Decimal) -> list[dict[str, Any]]:
    """Schedule rows in the functional currency for the notes: months through `through` from the translated journals,
    later months (maturity, current portion) at the closing rate of `through`."""
    agg: dict[str, dict[tuple[str, str], Decimal]] = defaultdict(lambda: defaultdict(lambda: ZERO))
    for j in journals:
        agg[j["month"]][(j["kind"], j["account"])] += _signed(j)
    out: list[dict[str, Any]] = []
    liab = rou = fin = deferred = ZERO
    has_slb, has_def = any("slbClosing" in r for r in rows), any("slbDeferred" in r for r in rows)
    has_sub = any("subleaseNetInvestment" in r for r in rows)
    written, changed = any("impairment" in r for r in rows), any("slbReleased" in r for r in rows)
    ni = accrued = ZERO
    for r in rows:
        m = r["month"]
        if m > through:
            out.append({**r, **{k: s2(r2(D(v) * closing)) for k, v in r.items() if k not in ("month", "periodEnd", "segment", "hasEvent") and _is_amount(v)}})
            continue
        g = agg[m]

        def acc(account: str, g: dict[tuple[str, str], Decimal] = g) -> Decimal:
            return sum((v for (_, a), v in g.items() if a == account), ZERO)

        o_l, o_r = liab, rou
        liab -= acc("lease_liability")
        rou += acc("rou_cost") + acc("rou_accdep")
        fin -= acc("slb_financing")
        deferred -= acc("slb_deferred_gain") + acc("slb_deferred_loss")
        slb_cols = {
            **({"slbGain": s2(-acc("slb_gain")), "slbAdditions": s2(-g[("initial", "slb_financing")]), "slbInterest": s2(g[("slb_interest", "slb_interest")]),
                "slbPayments": s2(g[("slb_payment", "slb_financing")]), "slbFxDiff": s2(-g[("fx", "slb_financing")]), "slbClosing": s2(fin)} if has_slb else {}),
            **({"slbGain": s2(-acc("slb_gain")), "slbDeferred": s2(deferred)} if has_def else {}),
        }
        if has_sub:
            ni += acc("sublease_receivable")
            accrued += acc("sublease_accrued")
            slb_cols |= {
                "subleaseIncome": s2(-acc("sublease_income")), "subleaseFinanceIncome": s2(-acc("sublease_finance_income")),
                "subleaseFinanceReceipts": s2(-g[("sublease_receipt", "sublease_receivable")]),
                "subleaseOperatingReceipts": s2(-g[("sublease_receipt", "sublease_income")]),
                "subleaseAdditions": s2(g[("sublease_initial", "sublease_receivable")]), "subleaseGain": s2(-acc("sublease_gain_loss")),
                "subleaseFxDiff": s2(g[("fx", "sublease_receivable")] + g[("fx", "sublease_accrued")]),
                "subleaseReturned": s2(-g[("sublease_end", "sublease_receivable")]), "subleaseEndFee": s2(g[("sublease_end", "sublease_cash")]),
                "subleaseNetInvestment": s2(ni), "subleaseAccrued": s2(accrued),
            }
        if changed:
            slb_cols["slbReleased"] = s2(g[("slb_change", "slb_financing")])
        if written:
            slb_cols["impairment"] = s2(-g[("impairment", "rou_accdep")])
        out.append({**slb_cols,
            "month": m, "periodEnd": r["periodEnd"], "segment": r.get("segment", 0), "hasEvent": r.get("hasEvent", False),
            "liabOpening": s2(o_l), "liabClosing": s2(liab), "rouOpening": s2(o_r), "rouClosing": s2(rou),
            "additions": s2(-g[("initial", "lease_liability")]), "interest": s2(-g[("interest", "lease_liability")]),
            "payments": s2(g[("payment", "lease_liability")]), "remeasurement": s2(-g[("remeasurement", "lease_liability")]),
            "derecognised": s2(g[("derecognition", "lease_liability")]), "fxDiff": s2(-g[("fx", "lease_liability")]),
            "rouAdditions": s2(g[("initial", "rou_cost")]), "rouAdjustment": s2(g[("remeasurement", "rou_cost")]),
            "depreciation": s2(-g[("depreciation", "rou_accdep")]), "rouDerecognised": s2(-g[("derecognition", "rou_cost")] - g[("sublease_end", "rou_cost")]),
            "provisionUnwind": s2(-g[("unwind", "restoration_provision")]), "gainLoss": s2(-acc("modification_gain_loss")),
            "penalty": s2(-g[("derecognition", "cash_payable")]), "fxLoss": s2(acc(FX_ACCOUNT)),
        })
    return out


def _is_amount(v: Any) -> bool:
    if not isinstance(v, str):
        return False
    try:
        Decimal(v)
    except ArithmeticError:
        return False
    return True


def expense_by_month(amounts: dict[str, Decimal], rates: Rates, through: str) -> dict[str, Decimal]:
    """Exempt leases: each month's expense at that month's average rate; later months at the last closing rate."""
    last = rates.get(through, (None, None))[0]
    out: dict[str, Decimal] = {}
    for m, v in amounts.items():
        if m <= through and m in rates:
            out[m] = r2(v * rates[m][1])
        elif m > through and last is not None:
            out[m] = r2(v * last)
    return out


def functional_rows(journals: list[dict[str, Any]], rows: list[dict[str, Any]], rates: Rates, through: str, currency: str = "") -> list[dict[str, Any]] | None:
    """A capitalised lease's rows in the functional currency through `through`, or None while a rate is missing."""
    if through not in rates:
        return None
    try:
        return rows_from(translate(journals, rates, through, currency), rows, through, rates[through][0])
    except MissingRate:
        return None
