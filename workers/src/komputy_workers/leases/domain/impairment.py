"""Impairment of the right-of-use asset (IFRS 16.33 with IAS 36; IFRS for SMEs 20.12 with Section 27).

When the asset is worth less to the company than its carrying amount, it is written down to what it is worth, the
recoverable amount, and the difference is an expense (IAS 36.59-60). What is owed to the lessor doesn't change. The
depreciation that follows spreads the new carrying amount over the life that is left (63). If the estimate improves
later, the asset is written back up, never above what it would stand at had it never been written down (114, 117).

A test is made at the close of a day, usually a month end, so that day's depreciation comes first: an asset tested on
31 December is compared with its carrying amount in the balance sheet of 31 December.

A lease in another currency: the asset is in the books at its historical rate, so what it is worth is given, and the
loss measured, in the functional currency. The schedule in the lease's currency falls by the same proportion.
"""

from __future__ import annotations

from collections.abc import Callable
from decimal import Decimal, localcontext
from typing import Any

from komputy_workers.leases.domain.dates import add_days
from komputy_workers.leases.domain.engine import CTX, ZERO, D, _rou_at, build_segments, put_on_balance, r2, s2

EVENT = "impairment"
METHODS = {"use": "value in use", "sell": "fair value less costs of disposal"}


def carrying(inputs: list[dict[str, Any]], on: str, dc: str) -> Decimal:
    """The right-of-use asset at the close of the day `on`, unrounded."""
    segs = build_segments(put_on_balance(inputs, dc)[1], dc)
    if not segs or segs[-1].event == "termination":
        return ZERO
    return _rou_at(segs[-1], add_days(on, 1), segs[0].start, dc)


def never_impaired(inputs: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """The same lease had it never been written down (117)."""
    return [x for x in inputs if x["event"] != EVENT]


def _amount(v: Any) -> Decimal | None:
    try:
        return D(str(v).replace(",", "").strip()) if str(v or "").strip() else None
    except ArithmeticError:
        return None


def measure(x: dict[str, Any], inputs: list[dict[str, Any]], on: str, dc: str, rate: Callable[[list[dict[str, Any]]], Decimal] | None = None,
            currency: str = "") -> tuple[dict[str, Any] | None, dict[str, str]]:
    """(the record kept on the lease's terms, field errors) for the form's answer `x`: basis "worth" (what the asset is
    worth now) or "loss" (its part of a loss found for a group of assets, 104), the amount, and how it was worked out.
    `rate`: functional currency per unit of the asset, for a lease in another currency."""
    amount = _amount(x.get("amount"))
    if amount is None or amount < 0 or (amount == 0 and x.get("basis") == "loss"):
        return None, {"impairment": "Enter the amount as a number."}
    if x.get("method") not in (None, "", *METHODS):
        return None, {"impairment": "Say how you worked out what the asset is worth."}
    without = never_impaired(inputs)
    before_fc, cap_fc = carrying(inputs, on, dc), carrying(without, on, dc)
    fx, fx_cap = (rate(inputs), rate(without)) if rate else (D(1), D(1))
    before, cap = r2(before_fc * fx), r2(cap_fc * fx_cap)
    if before <= 0 and cap <= 0:
        return None, {"effectiveDate": "There is no leased asset on the balance sheet on that day, so there is nothing to write down."}
    loss = amount if x.get("basis") == "loss" else before - amount
    if loss > before:
        return None, {"impairment": f"The asset is in the books at {before:,.2f} {currency} on that day, so the loss can't be more than that.".replace("  ", " ")}
    limited = False
    if loss < 0:
        if len(without) == len(inputs):
            return None, {"impairment": f"The asset is in the books at {before:,.2f} {currency} on that day, so at {amount:,.2f} it isn't impaired: there is nothing to record. "
                                        "A leased asset is only written up to take back an earlier impairment."}
        limited = before - loss > cap
        loss = max(loss, before - cap)
    if loss == 0:
        return None, {"impairment": ("The asset already stands at what it would be without the earlier impairment, so there is nothing left to take back." if limited
                                     else f"The asset is in the books at {before:,.2f} {currency} on that day already: there is nothing to record.")}
    with localcontext(CTX):
        loss_fc = before_fc if loss == before else r2(loss / before * before_fc) if before > 0 else r2(loss / fx_cap)
    return {
        "date": on, "basis": "loss" if x.get("basis") == "loss" else "worth", "amount": s2(amount), "method": x.get("method") or "",
        "loss": s2(loss_fc if rate else loss), "before": s2(before), "after": s2(before - loss), "limited": limited, "cap": s2(cap), "currency": currency,
        **({"functionalLoss": s2(loss)} if rate else {}),
    }, {}
