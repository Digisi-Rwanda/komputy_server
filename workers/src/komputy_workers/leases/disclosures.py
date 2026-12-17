"""IFRS 16 disclosure notes (lessee): the notes a company puts in its financial statements, built from the same monthly
schedules as the journals, for the financial year to the reporting month with the year before as comparative.

`build` is pure (tested); `notes` loads the data. Variable lease payments are the bank payments resolved as variable rent at month-end, posted. Subleases come from the
head lease's schedule (domain/sublease.py): income from subleasing (53(f)) and, as an intermediate lessor, the
lessor's amounts (90), changes in the net investment (93) and maturity analyses of rent to be received (94, 97). Which items a complete pack needs comes from
the IFRS rulebook in force (rule "disclosures"), so an approved amendment to the disclosure list changes the checklist.
"""

import io
from collections import defaultdict
from decimal import Decimal
from types import SimpleNamespace
from typing import Any

from sqlalchemy import func, select

from komputy_workers.leases import ifrs18
from komputy_workers.leases.domain.dates import month_end

D0 = Decimal("0")
CLASS_LABEL = {
    "property": "Property", "land": "Land", "buildings": "Buildings", "vehicles": "Vehicles", "equipment": "Equipment",
    "it_equipment": "IT equipment", "machinery": "Machinery", "other": "Other",
}
BANDS = [("Within 1 year", 12), ("1 to 2 years", 24), ("2 to 3 years", 36), ("3 to 4 years", 48), ("4 to 5 years", 60), ("After 5 years", 10**6)]

# Rulebook disclosure items -> where the pack answers them ("" = Komputy can't compute it).
ITEMS: dict[str, tuple[str, str, str]] = {
    "depreciation_by_class": ("Depreciation of right-of-use assets by class", "53(a)", "rou"),
    "interest_expense": ("Interest on lease liabilities", "53(b)", "pl"),
    "short_term_expense": ("Short-term lease expense", "53(c)", "pl"),
    "low_value_expense": ("Low-value lease expense", "53(d)", "pl"),
    "variable_expense": ("Variable lease payments not in the liability", "53(e)", "pl"),
    "sublease_income": ("Income from subleasing", "53(f)", "pl"),
    "total_cash_outflow": ("Total cash outflow for leases", "53(g)", "cash"),
    "rou_additions": ("Additions to right-of-use assets", "53(h)", "rou"),
    "sale_leaseback_gains": ("Gains or losses on sale and leaseback", "53(i)", "slb"),
    "rou_carrying_by_class": ("Carrying amount of right-of-use assets by class", "53(j)", "rou"),
    "maturity_analysis": ("Maturity analysis of lease liabilities", "58", "maturity"),
    "short_term_commitments": ("Short-term lease commitments", "55", "commitments"),
    "exemption_policy": ("Use of the short-term and low-value exemptions", "60", "policy"),
}


def _d(v: Any) -> Decimal:
    try:
        return Decimal(str(v)) if v not in (None, "") else D0
    except Exception:
        return D0


def m2(v: Decimal) -> str:
    return f"{v.quantize(Decimal('0.01')):.2f}"


def add_months(key: str, n: int) -> str:
    y, m = int(key[:4]), int(key[5:7]) + n
    y, m = y + (m - 1) // 12, (m - 1) % 12 + 1
    return f"{y:04d}-{m:02d}"


def months_apart(a: str, b: str) -> int:
    return (int(b[:4]) - int(a[:4])) * 12 + int(b[5:7]) - int(a[5:7])


def fy_first(key: str, fy_start: int) -> str:
    return f"{int(key[:4]) - (1 if int(key[5:7]) < fy_start else 0):04d}-{fy_start:02d}"


def bal_at(rows: list[dict], month: str, field: str) -> Decimal:
    """The closing balance at the end of `month`: the last row on or before it (0 before the lease starts)."""
    v = D0
    for r in rows:
        if r["month"] <= month:
            v = _d(r.get(field))
        else:
            break
    return v


def current_portion(rows: list[dict], month: str) -> Decimal:
    """The part of the liability at the end of `month` repaid within 12 months: principal (payments less interest) of the
    next 12 months, never more than the liability itself. A lease that hasn't started yet has none."""
    closing = bal_at(rows, month, "liabClosing")
    if closing <= 0:
        return D0
    until = add_months(month, 12)
    principal = sum((_d(r.get("payments")) - _d(r.get("interest")) for r in rows if month < r["month"] <= until), D0)
    return max(D0, min(closing, principal))


def label(cls: str) -> str:
    return CLASS_LABEL.get(cls, cls.replace("_", " ").capitalize())


def _window(leases: list[dict], start: str, end: str) -> dict[str, Any]:
    """Movements and balances of the capitalised leases for months start..end, per asset class."""
    before = add_months(start, -1)
    rou: dict[str, dict[str, Decimal]] = defaultdict(lambda: defaultdict(lambda: D0))
    liab: dict[str, Decimal] = defaultdict(lambda: D0)
    pl: dict[str, Decimal] = defaultdict(lambda: D0)
    rates: list[tuple[Decimal, Decimal]] = []
    sub: dict[str, Decimal] = defaultdict(lambda: D0)
    for lz in leases:
        pl["variable"] += sum((v for m, v in lz.get("variable", {}).items() if start <= m <= end), D0)  # 53(e), any lease
        kind = lz["exempt"] or lz.get("was")  # "was": expensed until it went onto the balance sheet (IFRS 16.7)
        if kind:
            for m, amt in lz["expense"].items():
                if start <= m <= end:
                    pl[kind] += amt  # short_term | low_value (IFRS 16 exemptions) | operating (IFRS for SMEs)
            pl["exemptPaid"] += sum((amt for m, amt in lz.get("paid", {}).items() if start <= m <= end), D0)
        if lz["exempt"]:
            pl["slbGain"] += sum((g for m, g in lz.get("slbGain", {}).items() if start <= m <= end), D0)  # an operating (SMEs) or exempt leaseback
            pl["slbInterest"] += sum((g for m, g in lz.get("slbInterest", {}).items() if start <= m <= end), D0)
            pl["gainLoss"] += sum((g for m, g in lz.get("modGain", {}).items() if start <= m <= end), D0)  # the buyer's financing a change extinguished
            # an operating sublease of a short-term lease (B58(a)): its income and the rent received
            sub["subleaseIncome"] += sum((v for m, v in lz.get("subIncome", {}).items() if start <= m <= end), D0)
            sub["subleaseOperatingReceipts"] += sum((v for m, v in lz.get("subReceived", {}).items() if start <= m <= end), D0)
            continue
        pl["fx"] += sum((v for m, v in lz.get("fxPaid", {}).items() if start <= m <= end), D0)  # IAS 21.28, realised on payment
        rows = lz["rows"]
        if not rows:
            continue
        c = rou[lz["assetClass"]]
        c["opening"] += bal_at(rows, before, "rouClosing")
        c["closing"] += bal_at(rows, end, "rouClosing")
        liab["opening"] += bal_at(rows, before, "liabClosing")
        liab["closing"] += bal_at(rows, end, "liabClosing")
        liab["current"] += current_portion(rows, end)
        liab["slbClosing"] += bal_at(rows, end, "slbClosing")
        sub["niOpening"] += bal_at(rows, before, "subleaseNetInvestment")
        sub["niClosing"] += bal_at(rows, end, "subleaseNetInvestment")
        pl["upfront"] += sum((v for m, v in lz.get("upfront", {}).items() if start <= m <= end), D0)
        for r in rows:
            if not start <= r["month"] <= end:
                continue
            pl["endFee"] += _d(r.get("penalty"))
            c["additions"] += _d(r.get("rouAdditions"))
            # the asset passed on to a finance sublease, and what came back when one ended early
            sublet = _d(r.get("subleaseAdditions")) - _d(r.get("subleaseGain")) + _d(r.get("subleaseEndFee"))
            back = _d(r.get("subleaseReturned"))
            c["modifications"] += _d(r.get("rouAdjustment")) - _d(r.get("rouDerecognised")) + sublet - back
            c["sublet"] += sublet
            c["returned"] += back
            for k in ("subleaseIncome", "subleaseFinanceIncome", "subleaseGain", "subleaseAdditions", "subleaseFinanceReceipts", "subleaseOperatingReceipts", "subleaseFxDiff", "subleaseReturned"):
                sub[k] += _d(r.get(k))
            c["depreciation"] += _d(r.get("depreciation"))
            imp = _d(r.get("impairment"))  # IAS 36.126: losses and losses taken back are shown apart
            c["impaired" if imp > 0 else "restored"] += abs(imp)
            pl["impaired" if imp > 0 else "restored"] += abs(imp)
            for k in ("additions", "interest", "payments"):
                liab[k] += _d(r.get(k))
            liab["modifications"] += _d(r.get("remeasurement")) - _d(r.get("derecognised"))
            pl["gainLoss"] += _d(r.get("gainLoss"))
            pl["slbGain"] += _d(r.get("slbGain"))
            pl["slbInterest"] += _d(r.get("slbInterest"))
            pl["fx"] += _d(r.get("fxLoss"))
            liab["fx"] += _d(r.get("fxDiff"))
            pl["contingent"] += _d(r.get("contingentRent"))
            if _d(r.get("additions")) and lz["rate"] is not None:
                rates.append((lz["rate"], _d(r.get("additions"))))
    total_add = sum((a for _, a in rates), D0)
    pl["sublease"] = sub["subleaseIncome"] + sub["subleaseFinanceIncome"]  # 53(f)
    pl["subleaseGain"] = sub["subleaseGain"]
    return {
        "rou": rou, "liab": liab, "pl": pl, "sub": sub,
        "rate": (sum((r * a for r, a in rates), D0) / total_add) if total_add else None,
    }


def _row(lbl: str, *vals: Any, kind: str | None = None) -> dict:
    return {"label": lbl, "values": [v if isinstance(v, str) else m2(v) for v in vals], **({"kind": kind} if kind else {})}


def build(leases: list[dict], key: str, fy_start: int, currency: str, policies: dict, items: list[str], entity: str = "", x18: dict | None = None) -> dict[str, Any]:
    """The notes for the financial year to `key` (YYYY-MM) with comparatives. `leases`: one dict per lease with an approved
    version: code, name, assetClass, currency, exempt (None | short_term | low_value), rows (schedule, by month), expense
    and paid ({month: amount} for exempt leases), rate (Decimal | None), commencement, options ([{kind, reasonablyCertain}]),
    indexLinked (bool)."""
    cur_from = fy_first(key, fy_start)
    prior_key, prior_from = add_months(key, -12), add_months(cur_from, -12)
    now, before = _window(leases, cur_from, key), _window(leases, prior_from, prior_key)
    end_date, prior_end = month_end(key), month_end(prior_key)
    cols = [f"Year to {end_date}", f"Year to {prior_end}"]
    applies18 = bool(x18 and x18["applies"])
    if applies18 and x18 and x18["firstYear"]:
        cols = [f"Year to {end_date}", f"Year to {prior_end} (restated)"]
    warnings: list[str] = []
    other_ccy = sorted({lz["currency"] for lz in leases if lz["currency"] and lz["currency"] != currency})
    if other_ccy:
        n = sum(1 for lz in leases if lz["currency"] in other_ccy)
        warnings.append(f"{n} lease{'s are' if n != 1 else ' is'} in {', '.join(other_ccy)}, not {currency}, and some exchange rates up to {key} are missing, so Komputy adds them without translating them. Add the rates in Settings under exchange rates.")
    if months_apart(cur_from, key) < 11:
        warnings.append(f"{key} isn't the last month of the financial year: the notes cover {cur_from} to {key}, with the same months a year earlier as comparative.")

    # Right-of-use assets by class (53(a), 53(h), 53(j)).
    classes = sorted(set(now["rou"]) | set(before["rou"]), key=lambda c: -now["rou"].get(c, {}).get("closing", D0))
    rou_tables = []
    any_sublet = any(x.get("sublet") for w in (now, before) for x in w["rou"].values())
    any_back = any(x.get("returned") for w in (now, before) for x in w["rou"].values())
    any_impaired, any_restored = (any(w["pl"][k] for w in (now, before)) for k in ("impaired", "restored"))
    for title, w in ((cols[0], now), (cols[1], before)):
        rc = [w["rou"].get(c) or defaultdict(lambda: D0) for c in classes]
        tot = lambda k, rc=rc: sum((x[k] for x in rc), D0)  # noqa: E731
        rou_tables.append({
            "title": title, "columns": ["", *[label(c) for c in classes], "Total"],
            "rows": [
                _row("Opening carrying amount", *[x["opening"] for x in rc], tot("opening"), kind="total"),
                _row("Additions", *[x["additions"] for x in rc], tot("additions")),
                _row("Modifications and remeasurements", *[x["modifications"] for x in rc], tot("modifications")),
                _row("Depreciation", *[-x["depreciation"] for x in rc], -tot("depreciation")),
                *([_row("Impairment losses", *[-x["impaired"] for x in rc], -tot("impaired"))] if any_impaired else []),
                *([_row("Impairment losses reversed", *[x["restored"] for x in rc], tot("restored"))] if any_restored else []),
                *([_row("Passed to finance subleases", *[-x["sublet"] for x in rc], -tot("sublet"))] if any_sublet else []),
                *([_row("Returned from finance subleases that ended early", *[x["returned"] for x in rc], tot("returned"))] if any_back else []),
                _row("Closing carrying amount", *[x["closing"] for x in rc], tot("closing"), kind="total"),
            ],
        })

    # Lease liabilities (IAS 7.44A-E, IAS 1 current split).
    has_fx = bool(now["liab"]["fx"] or before["liab"]["fx"])

    def liab_rows(w: dict) -> list[dict]:
        L = w["liab"]
        return [
            _row("Opening", L["opening"], kind="total"), _row("New leases", L["additions"]), _row("Interest", L["interest"]),
            _row("Lease payments", -L["payments"]), _row("Modifications and remeasurements", L["modifications"]),
            *([_row("Exchange differences", L["fx"])] if has_fx else []),
            _row("Closing", L["closing"], kind="total"), _row("Due within 12 months (current)", L["current"]),
            _row("Due after 12 months (non-current)", L["closing"] - L["current"]),
        ]
    ln, lb = liab_rows(now), liab_rows(before)
    liab_table = {"columns": ["", *cols], "rows": [{**a, "values": a["values"] + b["values"]} for a, b in zip(ln, lb, strict=True)]}

    # Profit or loss (53(a)-(e)).
    def dep_by_class(w: dict) -> dict[str, Decimal]:
        return {c: w["rou"].get(c, {}).get("depreciation", D0) for c in classes}
    dn, db = dep_by_class(now), dep_by_class(before)
    pl_rows = [_row(f"Depreciation: {label(c)}", dn[c], db[c]) for c in classes]
    pl_rows += [
        _row("Depreciation of right-of-use assets", sum(dn.values(), D0), sum(db.values(), D0), kind="total"),
        *impairment_pl(now, before),
        _row("Interest on lease liabilities", now["liab"]["interest"], before["liab"]["interest"]),
        _row("Short-term lease expense", now["pl"]["short_term"], before["pl"]["short_term"]),
        _row("Low-value lease expense", now["pl"]["low_value"], before["pl"]["low_value"]),
        _row("(Gain) or loss on modifications and early ends", -now["pl"]["gainLoss"], -before["pl"]["gainLoss"]),
        *slb_pl(now, before),
        *([_row("Exchange differences on leases", now["pl"]["fx"], before["pl"]["fx"])] if now["pl"]["fx"] or before["pl"]["fx"] else []),
        _row("Variable lease payments not in the liability", now["pl"]["variable"], before["pl"]["variable"]),
        _row("Income from subleasing", now["pl"]["sublease"], before["pl"]["sublease"]),
        *([_row("(Gain) or loss on finance subleases", -now["pl"]["subleaseGain"], -before["pl"]["subleaseGain"])] if now["pl"]["subleaseGain"] or before["pl"]["subleaseGain"] else []),
    ]

    # Cash (53(g)).
    def cash(w: dict) -> list[Decimal]:
        pay, intr, exp, var = w["liab"]["payments"], w["liab"]["interest"], w["pl"]["exemptPaid"], w["pl"]["variable"]
        upfront, fee = w["pl"]["upfront"], w["pl"]["endFee"]  # in the asset (24(b)) and in the gain or loss, so never in the liability's payments
        return [pay - intr, intr, upfront, fee, exp, var, pay + upfront + fee + exp + var]
    cn, cb = cash(now), cash(before)

    def cash_table(act: dict[str, str] | None) -> list[dict]:
        def lbl(text: str, flow: str) -> str:
            return f"{text} ({ACTIVITY18[act[flow]]})" if act else text
        return [
            _row(lbl("Principal portion of lease payments", "principal"), cn[0], cb[0]), _row(lbl("Interest portion of lease payments", "interest"), cn[1], cb[1]),
            *([_row(lbl("Lease payments made on or before the start date", "upfront"), cn[2], cb[2])] if cn[2] or cb[2] else []),
            *([_row(lbl("Fees paid to end leases early", "endFee"), cn[3], cb[3])] if cn[3] or cb[3] else []),
            _row(lbl("Short-term and low-value lease payments", "exempt"), cn[4], cb[4]),
            *([_row(lbl("Variable lease payments", "exempt"), cn[5], cb[5])] if cn[5] or cb[5] else []),
            _row("Total cash outflow for leases", cn[6], cb[6], kind="total"),
        ]
    cash_rows = cash_table(None)
    acts = {**ifrs18.DEFAULTS["cashFlows"], **((x18 or {}).get("cashFlows") or {})}
    if cn[2] or cb[2]:
        warnings.append(f"Rent paid on or before a lease's start date is shown in {ACTIVITY18[acts['upfront']]}. IAS 7 doesn't say where it belongs and companies differ, so agree it with your auditor.")
    extra_text = [
        *([f"Lease payments made on or before the start date are part of the right-of-use asset, not the lease liability (IFRS 16.24(b)). They are presented in {ACTIVITY18[acts['upfront']]}."] if cn[2] or cb[2] else []),
        *([f"Fees paid to end leases early settle the lease liability and are presented in {ACTIVITY18[acts['endFee']]}."] if cn[3] or cb[3] else []),
    ]

    # Maturity (58): undiscounted payments after the reporting date, reconciled to the liability.
    bands = {b: D0 for b, _ in BANDS}
    for lz in leases:
        if lz["exempt"]:
            continue
        for r in lz["rows"]:
            if r["month"] > key:
                gap = months_apart(key, r["month"])
                bands[next(b for b, lim in BANDS if gap <= lim)] += _d(r.get("payments"))
    undiscounted = sum(bands.values(), D0)
    closing = now["liab"]["closing"]
    mat_rows = [_row(b, v) for b, v in bands.items()]
    mat_rows += [
        _row("Total undiscounted lease payments", undiscounted, kind="total"),
        _row("Less: future interest", closing - undiscounted),
        _row("Lease liabilities", closing, kind="total"),
    ]

    # Short-term commitments (55).
    st_future = sum((amt for lz in leases if lz["exempt"] == "short_term" for m, amt in lz.get("paid", {}).items() if m > key), D0)

    # Policy and judgements (59, 60), from the company's policies and its leases.
    cap = [lz for lz in leases if not lz["exempt"]]
    st_classes = [label(c) for c in policies.get("shortTermClasses") or []]
    nl_classes = [label(c) for c in policies.get("separateNonLeaseClasses") or []]
    n_short = sum(1 for lz in leases if lz["exempt"] == "short_term")
    n_low = sum(1 for lz in leases if lz["exempt"] == "low_value")
    used_short, used_low = (n or sum(1 for lz in leases if lz.get("was") == k) for n, k in ((n_short, "short_term"), (n_low, "low_value")))
    with_options = [lz for lz in cap if any(o.get("kind") != "purchase" for o in lz["options"])]
    uncertain = [lz for lz in with_options if any(o.get("kind") != "purchase" and not o.get("reasonablyCertain") for o in lz["options"])]
    indexed = [lz for lz in cap if lz["indexLinked"]]
    not_started = [lz for lz in leases if lz["commencement"] and lz["commencement"] > end_date]
    who = entity or "The company"
    policy = [
        f"{who} leases {', '.join(sorted({label(lz['assetClass']).lower() for lz in cap})) or 'assets'}. At the start of each lease it recognises a right-of-use asset and a lease liability. "
        "The liability is the present value of the lease payments not yet paid; the asset is the liability plus payments made before the start, initial direct costs and restoration costs, less incentives received.",
        "The right-of-use asset is depreciated on a straight-line basis over the shorter of the lease term and the asset's useful life. "
        + ("Depreciation is classified in the operating category of the statement of profit or loss and interest on the liability in the financing category."
           if applies18 else "Interest on the liability is charged to finance costs."),
        "Payments are discounted at the rate implicit in the lease where it can be readily determined, and otherwise at the incremental borrowing rate."
        + (f" The weighted average rate applied to leases added in the year was {now['rate'] * 100:.2f}%." if now["rate"] is not None else ""),
        "When payments change with an index such as CPI, the liability is remeasured at the original discount rate when the change takes effect. "
        "A change in the lease term, or a change agreed with the lessor that is not a separate lease, is remeasured at a revised discount rate.",
        f"{who} "
        + ("does not recognise leases of 12 months or less" + (f" of {', '.join(st_classes).lower()}" if st_classes else "") if used_short or st_classes else "does not use the short-term lease exemption")
        + ", and "
        + ("does not recognise leases of low-value assets" if policies.get("lowValueElection") or used_low else "does not use the low-value exemption")
        + (". Payments on leases it does not recognise are expensed on a straight-line basis." if used_short or used_low or st_classes or policies.get("lowValueElection") else "."),
        *[f"{lz['code']} {lz['name']} was expensed as a {'short-term' if lz['was'] == 'short_term' else 'low-value'} lease until {lz['moved']}, when it stopped qualifying. "
          "From that date it is a new lease on the balance sheet: the liability is the present value of the payments still to be made, and the asset "
          "also takes in rent paid but not yet expensed, or is reduced by rent expensed but not yet paid (IFRS 16.7, 24 and 26)."
          for lz in leases if lz.get("was") and lz["moved"] >= f"{prior_from}-01"],
        ("Services in the rent are separated from the lease payments for " + ", ".join(nl_classes).lower() + "; for other assets they are treated as part of the lease."
         if nl_classes else "Services included in the rent are not separated: each lease and its services are treated as one lease component."),
    ]
    judgements = []
    if with_options:
        judgements.append(f"{len(with_options)} lease{'s have' if len(with_options) != 1 else ' has'} extension or termination options. "
                          f"{len(uncertain)} of them {'are' if len(uncertain) != 1 else 'is'} not reasonably certain to be used, so the payments in those periods are not in the liability.")
    if indexed:
        judgements.append(f"Payments on {len(indexed)} lease{'s' if len(indexed) != 1 else ''} change with an index. Future changes are not in the liability until they take effect.")
    if not_started:
        judgements.append(f"{len(not_started)} lease{'s have' if len(not_started) != 1 else ' has'} been signed but not yet started at {end_date}; they are not recognised.")
    if not judgements:
        judgements.append("No extension options, index-linked payments or signed leases not yet started affect future cash outflows beyond the liability.")

    translated = sorted({lz["fxFrom"] for lz in leases if lz.get("fxFrom")})
    if translated:
        policy.append(
            f"Leases in {', '.join(translated)} are measured in that currency and translated into {currency} (IAS 21): payments, interest and new leases at the "
            "average rate for the month, the right-of-use asset at the rate when it was recognised, and the lease liability at the closing rate, "
            "with exchange differences in profit or loss" + (f" in the {ifrs18.CATEGORY[x18['categories'].get('fx', 'financing')].lower()}." if applies18 and x18 else ".")
        )
    if applies18 and x18 and x18["early"]:
        policy.append(f"{who} applies IFRS 18 Presentation and Disclosure in Financial Statements from the year beginning {x18['from']}, earlier than required.")
    elif x18 and not applies18:
        policy.append(
            f"IFRS 18 Presentation and Disclosure in Financial Statements applies from the year beginning {x18['from']}. "
            "For leases it changes presentation only: interest on lease liabilities will be in the financing category of profit or loss and depreciation of right-of-use assets in the operating category, "
            f"interest paid on leases will be presented in {ACTIVITY18[x18['interestPaid']]}, and comparatives will be restated. The amounts recognised for leases do not change."
        )
    if applies18 and x18:
        pl_rows, pl_title, pl_refs = categorised(x18, classes, dn, db, now, before), "Lease amounts in profit or loss, by IFRS 18 category", "IFRS 16.53(a)-(f); IFRS 18.47, 52, 61, B54(c)"
        f = x18["cashFlows"]
        cash_rows = cash_table(acts)
        cash_text = [
            f"Principal is presented in {ACTIVITY18[f['principal']]} (IAS 7.17(e)). Interest paid is presented in {ACTIVITY18[f['interest']]} "
            + ("(IAS 7.34A)." if f["interest"] == "financing" else "(IAS 7.34B-34D, the company's main business being investing or financing customers).")
            + f" Short-term and low-value lease payments are presented in {ACTIVITY18[f['exempt']]} (IFRS 16.50(c)).",
            *extra_text,
        ]
        pl_text = [f"Depreciation of right-of-use assets ({currency} {m2(sum(dn.values(), D0))}) is part of the depreciation total in the single note required if expenses are presented by function (IFRS 18.83(a)(i))."]
    else:
        pl_title, pl_refs, pl_text = "Amounts recognised in profit or loss", "IFRS 16.53(a)-(f)", []
        cash_text = ["Principal is presented in financing activities. Short-term and low-value lease payments are presented in operating activities.", *extra_text]

    notes = [
        {"id": "policy", "title": "Leases: accounting policy", "refs": "IFRS 16.59-60" + ("" if applies18 or not x18 else "; IAS 8.30"), "text": policy, "tables": []},
        {"id": "rou", "title": "Right-of-use assets", "refs": "IFRS 16.53(a), (h), (j)", "text": [], "tables": rou_tables},
        {"id": "liabilities", "title": "Lease liabilities", "refs": "IFRS 16.47; IAS 7.44A-E; IAS 1.60", "text": [], "tables": [liab_table]},
        {"id": "pl", "title": pl_title, "refs": pl_refs, "text": pl_text, "tables": [{"columns": ["", *cols], "rows": pl_rows}]},
        {"id": "cash", "title": "Cash outflow for leases", "refs": "IFRS 16.53(g); IFRS 16.50" + ("; IAS 7.17(e), 34A-34D" if applies18 else ""), "text": cash_text,
         "tables": [{"columns": ["", *cols], "rows": cash_rows}]},
        {"id": "maturity", "title": "Maturity analysis of lease liabilities", "refs": "IFRS 16.58; IFRS 7.39", "text": [
            f"Contractual undiscounted payments at {end_date}.",
        ], "tables": [{"columns": ["", f"At {end_date}"], "rows": mat_rows}]},
        {"id": "commitments", "title": "Short-term lease commitments", "refs": "IFRS 16.55", "text": [
            f"Payments still due at {end_date} on short-term leases: {currency} {m2(st_future)}."
            if st_future else f"No short-term lease payments were due after {end_date}.",
        ], "tables": []},
        {"id": "judgements", "title": "Future cash outflows not in the liability", "refs": "IFRS 16.59(b)", "text": judgements, "tables": []},
    ]
    impaired = impairment_note(leases, prior_from, end_date, currency, x18["categories"].get("impairment", "operating") if applies18 and x18 else None)
    if impaired:
        notes.insert(2, impaired)
        policy.append("When there is a sign that a right-of-use asset may be worth less than its carrying amount, the company estimates its recoverable amount: the higher of its value in use and its fair value "
                      "less costs of disposal. The asset is written down to it and the loss is an expense. A loss is taken back when the estimate improves, up to what the asset would have stood at without it (IFRS 16.33, IAS 36).")
    slb_note = sale_leaseback_note(leases, prior_from, end_date, currency)
    if slb_note:
        notes.insert(notes.index(next(n for n in notes if n["id"] == "pl")) + 1, slb_note)
    from_smes = [f"{lz['code']} ({s['sublessee']})" for lz in leases for s in (lz.get("subleases") or []) if s.get("framework") == "SMES"]
    if from_smes:
        warnings.append(f"Recorded while the company was on IFRS for SMEs, so never classified under IFRS 16.B58: the sublease of {', '.join(from_smes)}. Check whether each is a finance or an operating lease.")
    sub_note = sublease_note(leases, now, before, cols, key, end_date, currency, applies18 and x18 is not None and x18["categories"].get("sublease", "investing"))
    if sub_note:
        notes.insert(notes.index(next(n for n in notes if n["id"] == "maturity")) + 1, sub_note)
    if applies18 and x18 and x18["firstYear"]:
        notes.append(transition18(x18, prior_end, db, before, cb))
    have = {n["id"] for n in notes}
    checklist = []
    for it in items:
        lbl, ref, where = ITEMS.get(it, (it.replace("_", " ").capitalize(), "", ""))
        if where == "slb" and not slb_note:
            checklist.append({"item": it, "label": lbl, "refs": f"IFRS 16.{ref}", "status": "included", "note": "No sale and leaseback in either year"})
            continue
        checklist.append({
            "item": it, "label": lbl, "refs": f"IFRS 16.{ref}" if ref else "",
            "status": "included" if where in have else "manual",
            "note": "" if where in have else ("Add from your own records" if where == "" else "Komputy doesn't cover this item yet"),
        })
    if impaired:
        checklist.append({"item": "impairment", "label": "Impairment of right-of-use assets: losses, losses taken back and what led to them", "refs": "IAS 36.126, 130", "status": "included", "note": ""})
    checklist += checklist18(x18, applies18)
    return {
        "period": key, "periodEnd": end_date, "fyFrom": cur_from, "priorPeriodEnd": prior_end, "currency": currency, "framework": "IFRS",
        "ifrs18": {k: x18[k] for k in ("from", "applies", "firstYear", "early")} if x18 else None,
        "leases": len(cap), "exemptLeases": n_short + n_low, "warnings": warnings, "notes": notes, "checklist": checklist,
    }


def agreed_by(vs: list[Any], key: str) -> list[Any]:
    """The approved versions of a lease in effect by the end of month `key`."""
    return [v for i, v in enumerate(vs) if i == 0 or (v.effective_date and v.effective_date.isoformat() <= month_end(key))]


async def rows_at(conn: Any, lease: Any, b: Any, vs: list[Any], key: str, smes: bool) -> list[dict[str, Any]]:
    """The schedule as it stood at the end of month `key`: the payments still to come are those agreed by then. A change
    that takes effect later (a rent rise in January, when December's notes are drawn up) isn't part of what was owed."""
    from komputy_workers.leases import sme
    from komputy_workers.leases.common import day_count, exemption_of, segment_inputs
    from komputy_workers.leases.domain.engine import compute

    rows = sorted(b.rows or [], key=lambda r: r["month"])
    agreed = agreed_by(vs, key)
    if not rows or len(agreed) == len(vs):
        return rows
    dc = await day_count(conn, lease.tenant_id)
    if smes:
        then = (await sme.sme_books(conn, agreed, await sme.decision_of(conn, lease.tenant_id, lease.id), dc))["rows"]
    elif exemption_of(agreed[-1].assessment) != "none":  # expensed until then: it had no schedule
        then = []
    else:
        then = compute(segment_inputs(agreed), dc).rows
    return [r for r in rows if r["month"] <= key] + [r for r in then if r["month"] > key]


async def notes(conn: Any, tenant_id: str, period: str | None) -> dict[str, Any]:
    from datetime import date

    from komputy_workers.leases.close import books_of
    from komputy_workers.leases.common import day_count
    from komputy_workers.leases.domain import slb, sublease
    from komputy_workers.leases.domain.engine import contract_flows, paid_at_start
    from komputy_workers.leases.rules import params
    from komputy_workers.runtime.db import metadata, table

    lt, vt, et, st = table("leases"), table("lease_versions"), table("lease_entities"), table("lease_setup_versions")
    if "ifrs18_from" not in et.c:  # columns from migration 0014; a worker reflected before it re-reads the table
        await conn.run_sync(lambda c: metadata.reflect(c, only=["lease_entities"], extend_existing=True))
        et = metadata.tables["lease_entities"]
    pt = table("lease_payment_lines")
    key = period or date.today().strftime("%Y-%m")
    entity = (await conn.execute(select(et).where(et.c.tenant_id == tenant_id))).first()
    pol = (await conn.execute(
        select(st.c.data).where(st.c.tenant_id == tenant_id, st.c.kind == "policies", st.c.status == "approved").order_by(st.c.version.desc()).limit(1)
    )).scalar()
    books = {b.lease_id: b for b in await books_of(conn, tenant_id)}
    versions: dict[str, list[Any]] = defaultdict(list)
    for v in (await conn.execute(select(vt).where(vt.c.tenant_id == tenant_id, vt.c.status == "approved").order_by(vt.c.n))).all():
        versions[v.lease_id].append(v)
    indexed_versions = set((await conn.execute(select(pt.c.version_id).where(pt.c.tenant_id == tenant_id, pt.c.kind == "index_linked"))).scalars())
    from komputy_workers.leases import fx
    from komputy_workers.leases.common import exemption_of, in_force, moved_index, segment_inputs, setup_versions

    functional = entity.currency if entity else ""
    fxv = in_force(await setup_versions(conn, tenant_id, "fx"), month_end(key))
    rates = fx.rates_of(fxv.data if fxv else None)
    # realised exchange differences on rent paid in the functional currency: posted batches only (reversals net them out)
    jl, jb = table("lease_journal_lines"), table("lease_journal_batches")
    fx_paid: dict[str, dict[str, Decimal]] = defaultdict(lambda: defaultdict(lambda: D0))
    for lid, month, amt in (await conn.execute(
        select(jl.c.lease_id, jb.c.period, func.sum(jl.c.debit - jl.c.credit))
        .select_from(jl.join(jb, jb.c.id == jl.c.batch_id))
        .where(jl.c.tenant_id == tenant_id, jl.c.kind == "fx_paid", jl.c.account == "fx_gain_loss", jb.c.status == "posted")
        .group_by(jl.c.lease_id, jb.c.period)
    )).all():
        fx_paid[lid][month] += _d(amt)
    # variable rent (53(e)): bank payments resolved as variable rent at month-end, posted (reversals net them out)
    variable: dict[str, dict[str, Decimal]] = defaultdict(lambda: defaultdict(lambda: D0))
    for lid, month, amt in (await conn.execute(
        select(jl.c.lease_id, jb.c.period, func.sum(jl.c.debit - jl.c.credit))
        .select_from(jl.join(jb, jb.c.id == jl.c.batch_id))
        .where(jl.c.tenant_id == tenant_id, jl.c.kind == "variable", jl.c.account == "variable_lease_expense", jb.c.status == "posted")
        .group_by(jl.c.lease_id, jb.c.period)
    )).all():
        variable[lid][month] += _d(amt)
    from komputy_workers.leases import sme
    from komputy_workers.leases.sme import SMES, framework_of, let_out

    smes = await framework_of(conn, tenant_id) == SMES
    out = []
    dc: str | None = None
    for lz in (await conn.execute(select(lt).where(lt.c.tenant_id == tenant_id))).all():
        vs, b = versions.get(lz.id), books.get(lz.id)
        if not vs or b is None:
            continue
        first, last = vs[0], vs[-1]
        a = first.assessment or {}
        treatment = getattr(b, "treatment", None) or ("expensed" if b.exempt else "capitalised")
        ex = exemption_of(a)
        exempt = ("operating" if treatment.startswith("operating") else ex if ex != "none" else "short_term") if b.exempt else None
        # an expensed lease that went onto the balance sheet: still expensed in the notes of a period that ended before then
        # (IFRS for SMEs: an operating lease until the agreed change that made it a finance lease, 20.8)
        since = (getattr(b, "classification", None) or {}).get("changeFrom") if smes else None
        mi = None if b.exempt else next((i for i, v in enumerate(vs) if i and v.n == since), None) if smes else moved_index(vs)
        moved = vs[mi].effective_date.isoformat() if mi else ""
        was = ("operating" if smes else ex) if mi else None
        # the other way round: a finance lease until the change, an operating lease since
        released = bool(was and smes and treatment.startswith("operating"))
        if was and moved > month_end(key):
            exempt, was, released = None if released else was, None, False
        expense: dict[str, Decimal] = defaultdict(lambda: D0)
        slb_gain: dict[str, Decimal] = defaultdict(lambda: D0)
        slb_int: dict[str, Decimal] = defaultdict(lambda: D0)
        fin_paid: dict[str, Decimal] = defaultdict(lambda: D0)  # an exempt leaseback: rent that repays the buyer's financing
        s_x = ((b.segments or [{}])[0] or {}).get("slb") or {}

        def exempt_lines(js: list[dict[str, Any]]) -> tuple[dict[str, Decimal], dict[str, Decimal], dict[str, Decimal], Decimal]:
            ex_, g_, i_ = defaultdict(lambda: D0), defaultdict(lambda: D0), defaultdict(lambda: D0)
            owed_ = D0
            for j in js:
                acc, m = j.get("account"), j["month"]
                if acc == "lease_expense":
                    ex_[m] += _d(j.get("debit")) - _d(j.get("credit"))
                elif acc == "slb_gain":
                    g_[m] += _d(j.get("credit")) - _d(j.get("debit"))
                elif acc == "slb_interest":
                    i_[m] += _d(j.get("debit")) - _d(j.get("credit"))
                if acc == "slb_financing" and m <= key:
                    owed_ += _d(j.get("credit")) - _d(j.get("debit"))
            return ex_, g_, i_, owed_

        def mod_lines(js: list[dict[str, Any]]) -> dict[str, Decimal]:
            g_: dict[str, Decimal] = defaultdict(lambda: D0)
            for j in js:
                if j.get("account") == "modification_gain_loss":
                    g_[j["month"]] += _d(j.get("credit")) - _d(j.get("debit"))
            return g_

        owed = D0
        mod_gain: dict[str, Decimal] = {}
        if exempt:
            expense, slb_gain, slb_int, owed = exempt_lines(b.journals or [])
            mod_gain = mod_lines(b.journals or []) if s_x.get("exempt") else {}
        if s_x.get("exempt") and (exempt or was):  # the rent that repays the buyer, as agreed at the period end
            dc = dc or await day_count(conn, tenant_id)
            for f in slb.followed(segment_inputs(agreed_by(vs, key) if exempt else vs[: (mi or 0) + 1]), dc)[0].actual():
                if exempt or f.date < moved:
                    fin_paid[f.date[:7]] += f.amount
        paid: dict[str, Decimal] = defaultdict(lambda: D0)
        if was:
            expense = exempt_lines([j for j in b.journals or [] if j.get("memo") != sme.CONTINGENT])[0]  # 20.11: a row of its own
            for f in [] if released else contract_flows(segment_inputs(vs[:mi])):
                if f.date < moved:  # rent due on the day itself is a payment of the lease on the balance sheet
                    paid[f.date[:7]] += f.amount
        if exempt or released:
            # as agreed at the period end: a change that takes effect later isn't a commitment yet (55)
            agreed = agreed_by(vs, key)
            decided = SimpleNamespace(decision="finance", facts=b.classification["facts"] | {"changeFrom": since}) if released else None
            for f in contract_flows(sme.operating_inputs(agreed, decided) if released else segment_inputs(agreed)):
                paid[f.date[:7]] += f.amount
        for m, v in fin_paid.items():  # not a lease payment (IFRS 16.101(b))
            paid[m] -= v
        upfront: dict[str, Decimal] = {}
        if not exempt and not smes:  # Section 20's notes have no total cash outflow
            dc = dc or await day_count(conn, tenant_id)
            upfront = paid_at_start(segment_inputs(vs), dc)
        # the rate of the day the lease came onto the balance sheet: a later change at another rate doesn't alter it
        on = vs[mi] if mi and not treatment.startswith("operating") else first
        rate = (on is not first and smes and b.classification.get("changeRate")) or (on.rate or {}).get("value")
        rows, currency, fx_from, closing = await rows_at(conn, lz, b, vs, key, smes), lz.currency, None, Decimal(1)
        # a sublease signed to start after the period end is not in this period's notes (IFRS 16 Appendix A: from its commencement)
        # and one that ended early after it was still running then
        subs = [s if not s.get("ended") or s["ended"] <= month_end(key) else {k: v for k, v in s.items() if k not in ("ended", "endFee")}
                for s in ((let_out(last.terms or {}, finance=not exempt and not released) if smes else last.terms) or {}).get("subleases") or [] if s["start"] <= month_end(key)]
        sub_rows = sublease.exempt_books({**(last.terms or {}), "subleases": subs})[0] if subs and exempt else []
        sub_income = {r["month"]: _d(r["subleaseIncome"]) for r in sub_rows}
        sub_received = {r["month"]: _d(r["subleaseOperatingReceipts"]) for r in sub_rows}
        if functional and lz.currency != functional and lz.currency in rates and key in rates[lz.currency]:
            r_ = rates[lz.currency]
            try:
                if exempt and s_x.get("exempt"):  # an exempt leaseback: every line as translated, the deferral at its own rate
                    paid = fx.expense_by_month(dict(paid), r_, key)
                    tl = fx.translate(b.journals or [], r_, key, lz.currency)
                    expense, slb_gain, slb_int, owed = exempt_lines(tl)
                    mod_gain = mod_lines(tl)
                    sub_income, sub_received = fx.expense_by_month(sub_income, r_, key), fx.expense_by_month(sub_received, r_, key)
                    closing = r_[key][0]
                elif exempt:
                    expense, paid = fx.expense_by_month(dict(expense), r_, key), fx.expense_by_month(dict(paid), r_, key)
                    sub_income, sub_received = fx.expense_by_month(sub_income, r_, key), fx.expense_by_month(sub_received, r_, key)
                    closing = r_[key][0]
                    if slb_gain:  # the asset leaves at its book value and deferred amounts at the rate they were deferred at
                        slb_gain = defaultdict(lambda: D0)
                        for j in fx.translate(b.journals or [], r_, key, lz.currency):
                            if j["account"] == "slb_gain":
                                slb_gain[j["month"]] += _d(j["credit"]) - _d(j["debit"])
                else:
                    if was:
                        paid = fx.expense_by_month(dict(paid), r_, key)
                        expense = exempt_lines(fx.translate(b.journals or [], r_, key, lz.currency))[0] if s_x.get("exempt") else fx.expense_by_month(dict(expense), r_, key)
                    # rent paid before the first month with a rate is translated with the asset, at the starting month's rate
                    at: dict[str, Decimal] = defaultdict(lambda: D0)
                    for m, v in upfront.items():
                        at[m if m in r_ or not rows else max(m, rows[0]["month"])] += v
                    upfront = fx.expense_by_month(at, r_, key)
                    rows = fx.rows_from(fx.translate(b.journals or [], r_, key, lz.currency), rows, key, r_[key][0])
                    closing = r_[key][0]
                currency, fx_from = functional, lz.currency
            except fx.MissingRate:
                pass  # stays in its own currency; build() warns that it isn't translated
        sub_future: list[tuple[str, Decimal, Decimal, Decimal]] = []
        fin_pv: list[tuple] = []
        if subs:
            dc = dc or await day_count(conn, tenant_id)
            comm = ("" if released else moved) or (first.terms or {}).get("commencementDate") or ""
            sub_future = sublease_future(sub_rows or b.rows or [], subs, comm, dc, key, closing)
            if smes:
                fin_pv = finance_sublease_pv(subs, comm, dc, key, closing)
        out.append({
            "code": lz.code, "name": lz.name, "assetClass": lz.asset_class, "currency": currency, "fxFrom": fx_from,
            "exempt": exempt, "was": was, "released": released, "moved": moved, "rows": rows, "expense": dict(expense), "paid": dict(paid), "upfront": upfront, "slbGain": dict(slb_gain), "slbInterest": dict(slb_int), "slbOwed": owed, "modGain": dict(mod_gain), "fxPaid": dict(fx_paid.get(lz.id, {})), "variable": dict(variable.get(lz.id, {})),
            "rate": _d(rate) if rate not in (None, "") else None, "commencement": (first.terms or {}).get("commencementDate"),
            "options": a.get("options") or [], "indexLinked": any(v.id in indexed_versions for v in vs),
            "impairments": [{**x, "reason": next((v.reason for v in vs if v.event == "impairment" and v.effective_date.isoformat() == x["date"]), "")}
                            for x in (last.terms or {}).get("impairments") or []],
            "slb": ((b.segments or [{}])[0] or {}).get("slb"), "subleases": subs, "subFuture": sub_future, "subFinPv": fin_pv, "subIncome": sub_income, "subReceived": sub_received,
            "classification": getattr(b, "classification", None),
        })
    if smes:
        items = (await params(conn, "sme_disclosures", month_end(key))).get("items") or list(SME_ITEMS)
        return build_smes(out, key, int(entity.fy_start_month or 1) if entity else 1, entity.currency if entity else "USD", items, entity.name if entity else "")
    items = (await params(conn, "disclosures", month_end(key))).get("items") or list(ITEMS)
    fy = int(entity.fy_start_month or 1) if entity else 1
    chosen = getattr(entity, "ifrs18_from", None) if entity else None
    chosen_s = chosen.isoformat() if hasattr(chosen, "isoformat") else chosen
    on = max(month_end(key), ifrs18.EFFECTIVE)  # an early adopter applies the provisions before the rulebook's effective date
    x18 = ifrs18.status(fy_first(key, fy), fy, chosen_s, getattr(entity, "interest_paid_activity", None) if entity else None, await params(conn, "ifrs18_presentation", on))
    return build(out, key, fy, entity.currency if entity else "USD", pol or {}, items, entity.name if entity else "", x18)


SME_ITEMS: dict[str, tuple[str, str, str]] = {
    "sme_finance_carrying_by_class": ("Finance leases: carrying amount by class of asset", "20.13(a)", "finance"),
    "sme_finance_minimum_payments": ("Finance leases: future minimum lease payments", "20.13(b)", "finance_payments"),
    "sme_operating_minimum_payments": ("Operating leases: future minimum lease payments", "20.16(a)", "operating"),
    "sme_operating_expense": ("Operating lease payments recognised as an expense", "20.16(b)", "pl"),
    "sme_description": ("General description of significant leasing arrangements", "20.13(c), 20.16(c)", "description"),
    "sme_sale_leaseback": ("Sale and leaseback: terms of the transactions", "20.35", "slb"),
    "sme_subleases": ("Space sublet to others: rent still to be received", "20.30", "subleases"),
    "sme_finance_subleases": ("Space sublet under finance leases: gross and net investment", "20.23", "finance_subleases"),
}
SME_BANDS = [("Not later than one year", 12), ("Later than one year and not later than five years", 60), ("Later than five years", 10**6)]


def build_smes(leases: list[dict], key: str, fy_start: int, currency: str, items: list[str], entity: str = "") -> dict[str, Any]:
    """IFRS for SMEs Section 20 lessee notes (20.13 finance leases, 20.16 operating leases) with comparatives."""
    cur_from = fy_first(key, fy_start)
    prior_key, prior_from = add_months(key, -12), add_months(cur_from, -12)
    now, before = _window(leases, cur_from, key), _window(leases, prior_from, prior_key)
    end_date, prior_end = month_end(key), month_end(prior_key)
    cols = [f"Year to {end_date}", f"Year to {prior_end}"]
    who = entity or "The company"
    fin = [lz for lz in leases if not lz["exempt"] and not lz.get("released")]
    ops = [lz for lz in leases if lz["exempt"] or lz.get("released")]  # released: a finance lease until its terms changed (20.8)
    warnings: list[str] = []
    other_ccy = sorted({lz["currency"] for lz in leases if lz["currency"] and lz["currency"] != currency})
    if other_ccy:
        warnings.append(f"Some leases are in {', '.join(other_ccy)}, not {currency}. Komputy adds them without translating them: translate them before you use these notes.")
    if months_apart(cur_from, key) < 11:
        warnings.append(f"{key} isn't the last month of the financial year: the notes cover {cur_from} to {key}, with the same months a year earlier as comparative.")
    suggested = [lz for lz in leases if (lz.get("classification") or {}).get("decided") is False]
    if suggested:
        warnings.append(f"{len(suggested)} lease{'s are' if len(suggested) != 1 else ' is'} classified on Komputy's suggestion and not yet confirmed by a reviewer. Confirm each on its lease page.")

    classes = sorted(set(now["rou"]) | set(before["rou"]), key=lambda c: -now["rou"].get(c, {}).get("closing", D0))
    carrying = {"columns": ["", f"At {end_date}", f"At {prior_end}"], "rows": [
        *[_row(label(c), now["rou"].get(c, {}).get("closing", D0), before["rou"].get(c, {}).get("closing", D0)) for c in classes],
        _row("Total", sum((now["rou"].get(c, {}).get("closing", D0) for c in classes), D0), sum((before["rou"].get(c, {}).get("closing", D0) for c in classes), D0), kind="total"),
    ]}
    liab = {"columns": ["", f"At {end_date}", f"At {prior_end}"], "rows": [
        _row("Finance lease obligations", now["liab"]["closing"], before["liab"]["closing"], kind="total"),
        _row("Due within one year (current)", now["liab"]["current"], before["liab"]["current"]),
        _row("Due after one year (non-current)", now["liab"]["closing"] - now["liab"]["current"], before["liab"]["closing"] - before["liab"]["current"]),
    ]}

    def bands(group: list[dict], use_paid: bool) -> dict[str, Decimal]:
        out = {b: D0 for b, _ in SME_BANDS}
        for lz in group:
            flows = lz.get("paid", {}).items() if use_paid else ((r["month"], _d(r.get("payments"))) for r in lz["rows"])
            for m, amt in flows:
                if m > key:
                    out[next(b for b, lim in SME_BANDS if months_apart(key, m) <= lim)] += amt
        return out
    fb, ob = bands(fin, False), bands(ops, True)
    f_total = sum(fb.values(), D0)
    fin_pay = {"columns": ["", f"At {end_date}"], "rows": [
        *[_row(b, v) for b, v in fb.items()], _row("Total future minimum lease payments", f_total, kind="total"),
        _row("Less: future finance charges", now["liab"]["closing"] - f_total), _row("Finance lease obligations", now["liab"]["closing"], kind="total"),
    ]}
    op_pay = {"columns": ["", f"At {end_date}"], "rows": [*[_row(b, v) for b, v in ob.items()], _row("Total", sum(ob.values(), D0), kind="total")]}
    dep = lambda w: sum((x.get("depreciation", D0) for x in w["rou"].values()), D0)  # noqa: E731
    pl = {"columns": ["", *cols], "rows": [
        _row("Operating lease payments recognised as an expense", now["pl"]["operating"], before["pl"]["operating"]),
        _row("Depreciation of assets held under finance leases", dep(now), dep(before)),
        *([_row("Impairment of assets held under finance leases", now["pl"]["impaired"], before["pl"]["impaired"])] if now["pl"]["impaired"] or before["pl"]["impaired"] else []),
        *([_row("Impairment of assets held under finance leases reversed", -now["pl"]["restored"], -before["pl"]["restored"])] if now["pl"]["restored"] or before["pl"]["restored"] else []),
        _row("Finance charges on finance leases", now["liab"]["interest"], before["liab"]["interest"]),
        _row("Contingent rents recognised as an expense", now["pl"]["contingent"], before["pl"]["contingent"]),
        *([_row("Gain (-) or loss on finance leases changed or ended early", -now["pl"]["gainLoss"], -before["pl"]["gainLoss"])] if now["pl"]["gainLoss"] or before["pl"]["gainLoss"] else []),
        *([_row("Income from space sublet to others", -now["sub"]["subleaseIncome"], -before["sub"]["subleaseIncome"])] if now["sub"]["subleaseIncome"] or before["sub"]["subleaseIncome"] else []),
        *([_row("Finance income on space sublet under finance leases", -now["sub"]["subleaseFinanceIncome"], -before["sub"]["subleaseFinanceIncome"])]
          if now["sub"]["subleaseFinanceIncome"] or before["sub"]["subleaseFinanceIncome"] else []),
        *([_row("Gain (-) or loss on space sublet under finance leases", -now["sub"]["subleaseGain"], -before["sub"]["subleaseGain"])]
          if now["sub"]["subleaseGain"] or before["sub"]["subleaseGain"] else []),
        *([_row("Gain (-) or loss on sale and leaseback", -now["pl"]["slbGain"], -before["pl"]["slbGain"])] if now["pl"]["slbGain"] or before["pl"]["slbGain"] else []),
    ]}

    as_paid = [lz for lz in ops if lz.get("classification", {}) and (lz.get("classification") or {}).get("inflationLinked")]
    policy = [
        f"{who} applies Section 20 of the IFRS for SMEs Accounting Standard. A lease is a finance lease when it transfers substantially all the risks and rewards incidental to ownership; all other leases are operating leases. "
        "Classification is made at the inception of the lease, on the substance of the arrangement.",
        "Finance leases are recognised at commencement as an asset and a liability at the lower of the fair value of the asset and the present value of the minimum lease payments, "
        "discounted at the interest rate implicit in the lease or, where that cannot be determined, the incremental borrowing rate. Payments are split between the finance charge and repayment of the liability. "
        "Contingent rents, including increases linked to a price index, are expensed when incurred. Assets are depreciated over the shorter of the lease term and their useful lives, unless ownership is reasonably certain to pass.",
        "Operating lease payments are recognised as an expense on a straight-line basis over the lease term"
        + (", except where the payments are structured to increase in line with expected general inflation, when the expense is the payment due" if as_paid else "")
        + ".",
    ]
    cls_counts = defaultdict(int)
    for lz in leases:
        cls_counts[label(lz["assetClass"]).lower()] += 1
    desc = [
        f"{who} holds {len(fin)} finance lease{'s' if len(fin) != 1 else ''} and {len(ops)} operating lease{'s' if len(ops) != 1 else ''}"
        + (f", covering {', '.join(f'{n} {c}' for c, n in sorted(cls_counts.items()))}" if cls_counts else "") + ".",
    ]
    if any(lz["indexLinked"] for lz in leases):
        desc.append(f"Payments on {sum(1 for lz in leases if lz['indexLinked'])} lease(s) are linked to a price index; on finance leases the increases are contingent rent.")
    for lz in leases:
        if lz.get("was") and prior_from <= lz["moved"][:7] <= key:
            desc.append(f"The terms of {lz['code']} {lz['name']} were changed on {lz['moved']}. " + (
                "It was a finance lease until then and is an operating lease from that date (20.8): the asset and the liability were derecognised, and the difference is in profit or loss."
                if lz.get("released") else "It was an operating lease until then and is a finance lease from that date (20.8)."))
    opts = [lz for lz in leases if any(o.get("kind") != "purchase" for o in lz["options"])]
    if opts:
        desc.append(f"{len(opts)} lease(s) include renewal or termination options.")
    notes = [
        {"id": "policy", "title": "Leases: accounting policy", "refs": "IFRS for SMEs 20.4-20.15", "text": policy, "tables": []},
        {"id": "finance", "title": "Assets held under finance leases", "refs": "IFRS for SMEs 20.13(a)", "text": [], "tables": [carrying, liab]},
        {"id": "finance_payments", "title": "Finance leases: future minimum lease payments", "refs": "IFRS for SMEs 20.13(b)", "text": [], "tables": [fin_pay]},
        {"id": "operating", "title": "Operating leases: future minimum lease payments", "refs": "IFRS for SMEs 20.16(a)",
         "text": [f"Payments due under non-cancellable operating leases at {end_date}."], "tables": [op_pay]},
        {"id": "pl", "title": "Lease amounts in profit or loss", "refs": "IFRS for SMEs 20.11, 20.16(b)", "text": [], "tables": [pl]},
        {"id": "description", "title": "Significant leasing arrangements", "refs": "IFRS for SMEs 20.13(c), 20.16(c)", "text": desc, "tables": []},
    ]
    written = impairment_lines(leases, prior_from, end_date, currency)
    if written:
        notes.append({"id": "impairment", "title": "Impairment of assets held under finance leases", "refs": "IFRS for SMEs 20.12, 27.32", "text": [
            *written, "Losses, and losses taken back, are in profit or loss, in the lines shown in the lease amounts in profit or loss."], "tables": []})
        policy.append("When there is a sign that an asset held under a finance lease may be impaired, its recoverable amount is estimated and the asset is written down to it. A loss is taken back when the estimate improves, "
                      "up to what the asset would have stood at without it (20.12, Section 27).")
    slb_note = sme_slb_note(leases, prior_from, end_date, currency)
    if slb_note:
        notes.append(slb_note)
    sub_note = sme_sublease_note(leases, key, end_date)
    fin_sub_note = sme_finance_sublease_note(leases, now, key, end_date)
    if sub_note or fin_sub_note:
        policy.append("Space sublet to others is classified by reference to the asset itself. "
                      + ("A sublease that transfers substantially all the risks and rewards of what is sublet is a finance lease: that part of the asset is derecognised and "
                         "a receivable is recognised at the net investment in the sublease, discounted at the interest rate implicit in it, with finance income at a constant "
                         "periodic rate (20.17-20.19). " if fin_sub_note else "")
                      + ("Other subleases are operating leases: the rent is recognised as income on a straight-line basis over the term of the sublease." if sub_note else ""))
    if sub_note:
        notes.append(sub_note)
    if fin_sub_note:
        notes.append(fin_sub_note)
    have = {n["id"] for n in notes}
    checklist = []
    for it in items:
        if it == "sme_sale_leaseback" and not slb_note:
            checklist.append({"item": it, "label": SME_ITEMS[it][0], "refs": "IFRS for SMEs 20.35", "status": "included", "note": "No sale and leaseback in either year"})
            continue
        if it == "sme_subleases" and not sub_note:
            checklist.append({"item": it, "label": SME_ITEMS[it][0], "refs": "IFRS for SMEs 20.30", "status": "included",
                              "note": "Nothing is sublet under an operating lease" if fin_sub_note else "Nothing is sublet"})
            continue
        if it == "sme_finance_subleases" and not fin_sub_note:
            checklist.append({"item": it, "label": SME_ITEMS[it][0], "refs": "IFRS for SMEs 20.23", "status": "included", "note": "Nothing is sublet under a finance lease"})
            continue
        lbl, ref, where = SME_ITEMS.get(it, (it.replace("_", " ").capitalize(), "", ""))
        checklist.append({"item": it, "label": lbl, "refs": f"IFRS for SMEs {ref}" if ref else "", "status": "included" if where in have else "manual",
                          "note": "" if where in have else "Komputy doesn't cover this item yet"})
    if written:
        checklist.append({"item": "sme_impairment", "label": "Impairment of assets held under finance leases", "refs": "IFRS for SMEs 27.32", "status": "included", "note": ""})
    return {
        "period": key, "periodEnd": end_date, "fyFrom": cur_from, "priorPeriodEnd": prior_end, "currency": currency, "framework": "IFRS for SMEs",
        "leases": len(fin), "exemptLeases": len(ops), "warnings": warnings, "notes": notes, "checklist": checklist,
    }


ACTIVITY18 = ifrs18.ACTIVITY


def sme_sublease_note(leases: list[dict], key: str, end_date: str) -> dict | None:
    """The company as lessor of space it sublets on operating leases: the rent still to come, in bands, and a description
    of each (20.30; 20.13(c) and 20.16(c) ask for the description of subleases)."""
    subs = [(lz, s) for lz in leases for s in (lz.get("subleases") or []) if s.get("classification") != "finance"]
    if not subs:
        return None
    bands = {b: D0 for b, _ in SME_BANDS}
    for lz in leases:
        for m, _, rent, _ in lz.get("subFuture") or []:
            bands[next(b for b, lim in SME_BANDS if months_apart(key, m) <= lim)] += rent
    text = [f"{lz['code']} {lz['name']}: {'all' if _d(s.get('share') or '1') == 1 else f'{_d(s.get("share")) * 100:.0f}%'} of the space {'was' if s.get('ended') else 'is'} sublet to {s['sublessee']} "
            f"from {s['start']} to {s['endDate']} under an operating lease"
            + (f", rising {_d(s.get('escalationPct')).normalize():f}% a year" if _d(s.get("escalationPct")) else "") + "."
            + (f" It ended early on {s['ended']}." if s.get("ended") else "") for lz, s in subs]
    return {"id": "subleases", "title": "Space sublet to others", "refs": "IFRS for SMEs 20.25, 20.30", "text": text, "tables": [
        {"title": "Rent still to be received", "columns": ["", f"At {end_date}"], "rows": [*[_row(b, v) for b, v in bands.items()], _row("Total", sum(bands.values(), D0), kind="total")]}]}


def sme_finance_sublease_note(leases: list[dict], now: dict, key: str, end_date: str) -> dict | None:
    """20.23: the company as lessor of space it sublets under finance leases. The gross investment and the present value
    of the payments still to be received, in the three bands, reconciled through the unearned finance income; no
    unguaranteed residual value, no allowance and no contingent rent are recorded; and a description of each."""
    subs = [(lz, s) for lz in leases for s in (lz.get("subleases") or []) if s.get("classification") == "finance"]
    if not subs:
        return None
    gross, pv = {b: D0 for b, _ in SME_BANDS}, {b: D0 for b, _ in SME_BANDS}
    resid = resid_pv = D0  # unguaranteed residual values: in the gross investment, not in the minimum lease payments
    for lz in leases:
        for m, g, p, *kind in lz.get("subFinPv") or []:
            b = next(b for b, lim in SME_BANDS if months_apart(key, m) <= lim)
            gross[b] += g
            if kind and kind[0] == "residual":
                resid, resid_pv = resid + g, resid_pv + p
            else:
                pv[b] += p
    g_total, ni = sum(gross.values(), D0), now["sub"]["niClosing"]  # the receivable as booked, to the cent
    resid_pv = resid_pv.quantize(Decimal("0.01"))
    shift = ni - resid_pv - sum(pv.values(), D0)  # rounding: the bands are exact, the books are rounded month by month
    if shift:
        last = next((b for b, _ in reversed(SME_BANDS) if pv[b]), SME_BANDS[0][0])
        pv[last] += shift
    text = [f"{lz['code']} {lz['name']}: {'all' if _d(s.get('share') or '1') == 1 else f'{_d(s.get("share")) * 100:.0f}%'} of the asset {'was' if s.get('ended') else 'is'} sublet to {s['sublessee']} "
            f"from {s['start']} to {s['endDate']} under a finance lease, at an interest rate implicit in it of {_d(s.get('rate')) * 100:.2f}%"
            + (f", the rent rising {_d(s.get('escalationPct')).normalize():f}% a year" if _d(s.get("escalationPct")) else "") + "."
            + (f" It ended early on {s['ended']}." if s.get("ended") else
               f" It is expected to be worth {_d(s['residualValue']):,.2f} when it comes back, an unguaranteed residual value." if _d(s.get("residualValue")) else "")
            for lz, s in subs]
    text.append(("Unguaranteed residual values accrue to the company as shown below; the subleases" if resid else "No unguaranteed residual value accrues to the company, the subleases")
                + " have no contingent rent, and no allowance for uncollectable payments is recorded.")
    return {"id": "finance_subleases", "title": "Space sublet under finance leases", "refs": "IFRS for SMEs 20.17-20.19, 20.23", "text": text, "tables": [
        {"title": "Payments still to be received", "columns": ["", "Gross investment", "Present value of minimum lease payments"],
         "rows": [*[_row(b, gross[b], pv[b]) for b, _ in SME_BANDS], _row("Total", g_total, ni - resid_pv, kind="total")]},
        {"title": "Net investment in finance subleases", "columns": ["", f"At {end_date}"], "rows": [
            _row("Gross investment", g_total), _row("Less: unearned finance income", ni - g_total),
            _row("Net investment (receivable)", ni, kind="total"), _row("Of which: present value of minimum lease payments", ni - resid_pv),
            _row("Of which: present value of unguaranteed residual values", resid_pv), _row("Unguaranteed residual values (undiscounted)", resid)]}]}


def finance_sublease_pv(subs: list[dict], comm: str, dc: str, key: str, rate: Decimal = Decimal(1)) -> list[tuple]:
    """Each payment a finance sublease still has to make after month `key`, and what it is worth at the period end at
    the rate implicit in the sublease (20.23(a)), at `rate` (the closing rate, when the notes translate the lease). An
    unguaranteed residual value still to come back is one more, marked "residual"."""
    from dataclasses import replace
    from decimal import localcontext

    from komputy_workers.leases.domain import sublease
    from komputy_workers.leases.domain.dates import next_month_key
    from komputy_workers.leases.domain.engine import CTX, month_end_at, pos

    at = month_end_at(f"{next_month_key(key)}-01")
    out = []
    with localcontext(CTX):
        for s in (sublease.Sublease.of(x) for x in subs if x.get("classification") == "finance"):
            for f in sublease.receipts(s):
                if pos(f) > at and not (s.ended and f.at >= s.ended):
                    out.append((f.at[:7], f.amount * rate, sublease.net_investment(replace(s, residual=Decimal(0)), [f], at, comm, dc) * rate))
            if s.residual and not s.ended and s.back > at[0]:
                out.append((s.back[:7], s.residual * rate, sublease.net_investment(s, [], at, comm, dc) * rate, "residual"))
    return out


def sme_slb_note(leases: list[dict], since: str, end_date: str, currency: str) -> dict | None:
    """20.35: the terms of each sale and leaseback, and where its profit went (20.33-20.34)."""
    text = []
    for lz in leases:
        m, comm = (lz.get("classification") or {}).get("saleLeaseback"), lz.get("commencement") or ""
        if not m or comm > end_date:
            continue
        if m["leaseback"] == "financing":  # 23.51: a loan from the buyer, as long as it is owed
            lc = lz.get("fxFrom") or currency
            rows = [r for r in lz.get("rows") or [] if r["month"] <= end_date[:7]]
            owed = _d(rows[-1].get("slbClosing")) if rows else D0
            if comm < since and not owed:
                continue
            rate = f" at an effective interest rate of {_d(m['effectiveRate']) * 100:.2f}%" if m.get("effectiveRate") else ""
            text.append(f"On {comm} the company transferred {lz['name']} ({lz['code']}) for {lc} {m2(_d(m['proceeds']))} and leased it back, with a price of "
                        f"{lc} {m2(_d(m['repurchasePrice']))} to buy it back. Because the company can buy it back it keeps control of the asset (23.51), "
                        f"so no sale is recognised: the asset stays in property, plant and equipment and the proceeds are a loan repaid by the rent and the "
                        f"repurchase price{rate}. {lc} {m2(owed)} was owed on it at {end_date}.")
            continue
        if comm < since:
            continue
        kind = "a finance lease" if m["leaseback"] == "finance" else "an operating lease"
        lc = lz.get("fxFrom") or currency  # the sale's figures are in the lease's currency
        carried = (f"{currency} {m2(_d(m['carryingFunctional']))}" if m.get("carryingFunctional") not in (None, "") else f"{lc} {m2(_d(m['carryingAmount']))}")
        line = (f"On {comm} the company sold {lz['name']} ({lz['code']}), carried at {carried}, for {lc} {m2(_d(m['proceeds']))} "
                f"(fair value {lc} {m2(_d(m['fairValue']))}) and leased it back under {kind}. ")
        parts = []
        if _d(m["recognised"]):
            parts.append(f"a {'gain' if _d(m['recognised']) > 0 else 'loss'} of {lc} {m2(abs(_d(m['recognised'])))} was recognised at the sale")
        if _d(m["deferredGain"]):
            parts.append(f"{lc} {m2(_d(m['deferredGain']))} was deferred and is released over the lease term"
                         + (" (20.33)" if m["leaseback"] == "finance" else ", being the excess of the price over fair value (20.34)"))
        if _d(m["deferredLoss"]):
            parts.append(f"a loss of {lc} {m2(_d(m['deferredLoss']))} made up for by rent below market was deferred and is released in proportion to the rent (20.34)")
        joined = "; ".join(parts)
        if lc != currency:
            joined += (f" (amounts in {lc}; in {currency} the price is translated at the rate for the month of the sale, the asset leaves at its carrying amount and deferred amounts are released at the rate they were deferred at)" if parts else "")
        moved = (lz.get("classification") or {}).get("changeDate")
        if moved and moved <= end_date and (_d(m["deferredGain"]) or _d(m["deferredLoss"])):  # 20.8: the class changed, the sale didn't
            joined += (f"; the leaseback became {'an operating' if m['leaseback'] == 'finance' else 'a finance'} lease on {moved}, and what was "
                       "deferred at the sale goes on being released as it was set then")
        text.append(line + (joined[:1].upper() + joined[1:] + "." if parts else "No profit or loss arose."))
    if not text:
        return None
    return {"id": "slb", "title": "Sale and leaseback transactions", "refs": "IFRS for SMEs 20.32-20.35", "text": text, "tables": []}


def impairment_pl(now: dict, before: dict) -> list[dict]:
    """IAS 36.126: impairment losses and losses taken back, each with a line in the years that have one."""
    lost, back = ((now["pl"].get(k, D0), before["pl"].get(k, D0)) for k in ("impaired", "restored"))
    return [*([_row("Impairment of right-of-use assets", *lost)] if any(lost) else []),
            *([_row("Impairment of right-of-use assets reversed", -back[0], -back[1])] if any(back) else [])]


def impairment_lines(leases: list[dict], since: str, end_date: str, currency: str) -> list[str]:
    """Each write-down, and each one taken back, in the two years: what led to it, the amount, what the asset was worth
    and how that was worked out (IAS 36.130)."""
    from komputy_workers.leases.domain.impairment import METHODS

    out = []
    for lz in leases:
        for x in lz.get("impairments") or []:
            if not f"{since}-01" <= x["date"] <= end_date:
                continue
            cur, loss = x.get("currency") or currency, _d(x["before"]) - _d(x["after"])
            line = (f"{lz['code']} {lz['name']} ({label(lz['assetClass']).lower()}): on {x['date']} the leased asset was written down by {cur} {m2(loss)}, from {m2(_d(x['before']))} to {m2(_d(x['after']))}."
                    if loss > 0 else f"{lz['code']} {lz['name']} ({label(lz['assetClass']).lower()}): on {x['date']} {cur} {m2(-loss)} of an earlier impairment was taken back, from {m2(_d(x['before']))} to {m2(_d(x['after']))}.")
            how = METHODS.get(x.get("method") or "")
            if x.get("basis") == "loss":
                line += " It is the asset's share of the loss on the group of assets it was tested with" + (f", whose recoverable amount is its {how}." if how else ".")
            else:
                line += f" Its recoverable amount was {cur} {m2(_d(x['amount']))}" + (f", its {how}." if how else ".")
            if x.get("limited"):
                line += " The asset isn't written up beyond what it would have stood at without the impairment."
            out.append(line + (f" What led to it: {x['reason'].rstrip('.')}." if x.get("reason") else ""))
    return out


def impairment_note(leases: list[dict], since: str, end_date: str, currency: str, category: str | None) -> dict | None:
    text = impairment_lines(leases, since, end_date, currency)
    if not text:
        return None
    text.append("Losses, and losses taken back, are in " + (f"the {ifrs18.CATEGORY[category].lower()} of profit or loss" if category else "profit or loss")
                + ", in the lines shown in the amounts recognised for leases. Depreciation after that day spreads the new carrying amount over the life that is left (IAS 36.63).")
    return {"id": "impairment", "title": "Impairment of right-of-use assets", "refs": "IFRS 16.33; IAS 36.126, 130", "text": text, "tables": []}


def slb_pl(now: dict, before: dict, both: bool = False) -> list[Any]:
    """53(i): the gain or loss on sale and leaseback; with it, interest on the buyer's financing (IFRS 9, not a lease).
    Rows only appear in a year that has them; with both=True the list is always [gain row | None, interest row | None]."""
    g = (-now["pl"]["slbGain"], -before["pl"]["slbGain"])
    i = (now["pl"]["slbInterest"], before["pl"]["slbInterest"])
    rows = [_row("(Gain) or loss on sale and leaseback", *g) if any(g) else None,
            _row("Interest on sale and leaseback financing", *i) if any(i) else None]
    return rows if both else [r for r in rows if r is not None]


def sale_leaseback_note(leases: list[dict], since: str, end_date: str, currency: str) -> dict | None:
    """IFRS 16.59(d) and B52, with 53(i): each sale and leaseback that started in the two years or still owes financing."""
    text: list[str] = []
    for lz in leases:
        s, comm = lz.get("slb"), lz.get("commencement") or ""
        if not s or comm > end_date:
            continue
        moved = lz.get("moved") if not lz.get("exempt") else ""  # expensed until then, on the balance sheet since
        owed = _d(lz.get("slbOwed")) if s.get("exempt") and not moved else bal_at(lz["rows"], end_date[:7], "slbClosing")
        if comm[:7] < since and not owed:
            continue
        lc = lz.get("fxFrom") or currency  # the sale's figures are in the lease's currency; the rows are in the functional one
        cur = lambda k, s=s, lc=lc: f"{lc} {m2(_d(s.get(k)))}"  # noqa: E731
        carried = f"{currency} {m2(_d(s['carryingFunctional']))}" if s.get("carryingFunctional") not in (None, "") else cur("carryingAmount")
        if s.get("isSale") and s.get("exempt"):
            kind = "low-value" if (lz.get("exempt") or lz.get("was")) == "low_value" else "short-term"
            d = _d(s.get("deferred"))
            line = (f"{lz['name']}: sold on {comm} for {cur('proceeds')} (fair value {cur('fairValue')}, carrying amount {carried}) and leased back. "
                    + (f"The leaseback was expensed as a {kind} lease until {moved}, when it went onto the balance sheet (IFRS 16.7). " if moved else
                       f"The leaseback is a {kind} lease, so no right-of-use asset or lease liability is recognised and the rent is expensed (IFRS 16.6). ") +
                    f"The gain on the rights transferred to the buyer is {cur('gain')} (IFRS 16.100(a)); "
                    + (f"the {lc} {m2(d)} relating to the rights the leaseback keeps is deferred and reduces the lease expense over the leaseback."
                       if d > 0 else f"{lc} {m2(-d)} relating to the rights the leaseback keeps, with any rent paid in advance, is added to the lease expense over the leaseback."
                       if d < 0 else "nothing relates to the rights the leaseback keeps.")
                    + (" What was still deferred when it went onto the balance sheet is part of the right-of-use asset." if d and moved else ""))
            if _d(s.get("financing")):
                line += (f" The price was {cur('financing')} above fair value: that is financing from the buyer, repaid out of the rent (IFRS 16.101(b)). "
                         f"It stood at {currency} {m2(owed)} at {end_date}.")
        elif s.get("isSale"):
            line = (f"{lz['name']}: sold on {comm} for {cur('proceeds')} (fair value {cur('fairValue')}, carrying amount {carried}) and leased back. "
                    f"The right-of-use asset is {cur('rou')}, the part of the carrying amount the leaseback keeps (IFRS 16.100(a)), and the gain on the rights transferred to the buyer is {cur('gain')}.")
            if _d(s.get("financing")):
                line += (f" The price was {cur('financing')} above fair value: that is financing from the buyer, repaid out of the rent (IFRS 16.101(b)). "
                         f"It stood at {currency} {m2(owed)} at {end_date}.")
            if _d(s.get("prepayment")):
                line += f" The price was {cur('prepayment')} below fair value: that is rent paid in advance and is part of the right-of-use asset (IFRS 16.101(a))."
        else:
            line = (f"{lz['name']}: transferred on {comm} for {cur('proceeds')} and leased back, but the transfer is not a sale under IFRS 15. "
                    "The asset stays in property, plant and equipment and the proceeds are a financial liability at amortised cost (IFRS 16.103; IFRS 9), "
                    f"repaid by the rent at an effective rate of {_d(s.get('rate')) * 100:.2f}%. It stood at {currency} {m2(owed)} at {end_date}.")
        text.append(line)
    if not text:
        return None
    text.append("Payments that repay the buyer's financing are not lease payments: they are excluded from the lease liability, its maturity analysis and the cash outflow for leases.")
    return {"id": "slb", "title": "Sale and leaseback transactions", "refs": "IFRS 16.53(i), 59(d), 98-103, B52", "text": text, "tables": []}


def categorised(x18: dict, classes: list[str], dn: dict, db: dict, now: dict, before: dict) -> list[dict]:
    """IFRS 18: lease income and expenses grouped by statement of profit or loss category, with a total per category.
    The categories come from the rulebook's ifrs18_presentation provision."""
    cat = x18["categories"]
    dep = (sum(dn.values(), D0), sum(db.values(), D0))
    st, lv, gl = (now["pl"]["short_term"], before["pl"]["short_term"]), (now["pl"]["low_value"], before["pl"]["low_value"]), (-now["pl"]["gainLoss"], -before["pl"]["gainLoss"])
    intr = (now["liab"]["interest"], before["liab"]["interest"])
    fxd = (now["pl"].get("fx", D0), before["pl"].get("fx", D0))
    var = (now["pl"].get("variable", D0), before["pl"].get("variable", D0))
    sub = (now["pl"].get("sublease", D0), before["pl"].get("sublease", D0))  # income: shown as a negative amount among expenses
    sg = (now["pl"].get("subleaseGain", D0), before["pl"].get("subleaseGain", D0))
    lines: list[tuple[str, list[dict], tuple[Decimal, Decimal] | None]] = [
        ("depreciation", [*[_row(f"Depreciation: {label(c)}", dn[c], db[c]) for c in classes], _row("Depreciation of right-of-use assets", *dep)], dep),
        *[("impairment", [r], (_d(r["values"][0]), _d(r["values"][1]))) for r in impairment_pl(now, before)],
        ("short_term", [_row("Short-term lease expense", *st)], st),
        ("low_value", [_row("Low-value lease expense", *lv)], lv),
        ("gainLoss", [_row("(Gain) or loss on modifications and early ends", *gl)], gl),
        *[(k, [r], (_d(r["values"][0]), _d(r["values"][1]))) for k, r in zip(("gainLoss", "interest"), slb_pl(now, before, both=True), strict=True) if r is not None],
        *([("fx", [_row("Exchange differences on leases", *fxd)], fxd)] if any(fxd) else []),
        ("variable", [_row("Variable lease payments not in the liability", *var)], var),
        *([("sublease", [_row("Income from subleasing", -sub[0], -sub[1])], (-sub[0], -sub[1]))] if any(sub) else []),
        *([("sublease", [_row("(Gain) or loss on finance subleases", -sg[0], -sg[1])], (-sg[0], -sg[1]))] if any(sg) else []),
        ("interest", [_row("Interest on lease liabilities", *intr)], intr),
    ]
    total_label = {"operating": "Lease amounts in operating profit", "investing": "Lease amounts in the investing category", "financing": "Lease amounts in the financing category"}
    out: list[dict] = []
    for c in ("operating", "investing", "financing"):
        mine = [x for x in lines if cat.get(x[0], "operating") == c]
        if not mine:
            continue
        out.append({"label": ifrs18.CATEGORY[c], "values": [], "kind": "heading"})
        for _, rows, _ in mine:
            out += rows
        out.append(_row(total_label[c], sum((a[0] for _, _, a in mine if a), D0), sum((a[1] for _, _, a in mine if a), D0), kind="total"))
    if not any(sub):
        out.append(_row("Income from subleasing", "0.00", "0.00"))
    return out


def sublease_future(rows: list[dict], subs: list[dict], comm: str, dc: str, key: str, rate: Decimal = Decimal(1)) -> list[tuple[str, Decimal, Decimal, Decimal]]:
    """The rent still to be received and the finance income still to be earned after month `key`, month by month, for
    the subleases given (those started by the period end), at `rate` (the closing rate, when the notes translate the
    lease). Recomputed from the subleases rather than read off the rows, which also carry a sublease signed for later."""
    from komputy_workers.leases.domain import sublease

    stub = [{"month": r["month"], "periodEnd": r["periodEnd"]} for r in sorted(rows, key=lambda r: r["month"])]
    sublease.extend(stub, [], {"subleases": subs}, comm, dc, {})
    cols = ("subleaseFinanceReceipts", "subleaseOperatingReceipts", "subleaseFinanceIncome")
    return [(r["month"], *(_d(r[c]) * rate for c in cols)) for r in stub if r["month"] > key]


def sublease_note(leases: list[dict], now: dict, before: dict, cols: list[str], key: str, end_date: str, currency: str, category: str | bool) -> dict | None:
    """The company as an intermediate lessor (IFRS 16.89-97): income by type (90), changes in the net investment in
    finance subleases (93), and the undiscounted rent still to be received, by year (94 finance, 97 operating), the
    finance part reconciled to the net investment."""
    subs = [(lz, s) for lz in leases for s in (lz.get("subleases") or [])]
    if not subs:
        return None
    a, b = now["sub"], before["sub"]
    income = [
        _row("Finance income on the net investment in finance subleases", a["subleaseFinanceIncome"], b["subleaseFinanceIncome"]),
        _row("Gain or (loss) on finance subleases", a["subleaseGain"], b["subleaseGain"]),
        _row("Lease income from operating subleases", a["subleaseIncome"], b["subleaseIncome"]),
        _row("Income from subleasing (IFRS 16.53(f))", a["subleaseIncome"] + a["subleaseFinanceIncome"], b["subleaseIncome"] + b["subleaseFinanceIncome"], kind="total"),
    ]
    has_fx = bool(a["subleaseFxDiff"] or b["subleaseFxDiff"])
    ni = [
        _row("Opening", a["niOpening"], b["niOpening"], kind="total"),
        _row("New finance subleases", a["subleaseAdditions"], b["subleaseAdditions"]),
        _row("Finance income", a["subleaseFinanceIncome"], b["subleaseFinanceIncome"]),
        _row("Rent received", -a["subleaseFinanceReceipts"], -b["subleaseFinanceReceipts"]),
        *([_row("Ended early: the right-of-use asset came back", -a["subleaseReturned"], -b["subleaseReturned"])] if a["subleaseReturned"] or b["subleaseReturned"] else []),
        *([_row("Exchange differences", a["subleaseFxDiff"], b["subleaseFxDiff"])] if has_fx else []),
        _row("Closing", a["niClosing"], b["niClosing"], kind="total"),
    ]
    fin = {lbl: D0 for lbl, _ in BANDS}
    op = {lbl: D0 for lbl, _ in BANDS}
    unearned = D0
    for lz in leases:
        for m, fin_rent, op_rent, fin_income in lz.get("subFuture") or []:
            band = next(lbl for lbl, lim in BANDS if months_apart(key, m) <= lim)
            fin[band] += fin_rent
            op[band] += op_rent
            unearned += fin_income
    tables = [{"title": "Amounts recognised in profit or loss", "columns": ["", *cols], "rows": income}]
    if any(r["values"] != ["0.00", "0.00"] for r in ni):
        tables.append({"title": "Net investment in finance subleases", "columns": ["", *cols], "rows": ni})
    if any(fin.values()):
        total = sum(fin.values(), D0)
        tables.append({"title": "Finance subleases: rent to be received", "columns": ["", f"At {end_date}"], "rows": [
            *[_row(lbl, v) for lbl, v in fin.items()],
            _row("Total undiscounted rent to be received", total, kind="total"),
            _row("Less: unearned finance income", -unearned),
            _row("Net investment in finance subleases", total - unearned, kind="total"),
        ]})
    if any(op.values()):
        tables.append({"title": "Operating subleases: rent to be received", "columns": ["", f"At {end_date}"], "rows": [
            *[_row(lbl, v) for lbl, v in op.items()], _row("Total undiscounted rent to be received", sum(op.values(), D0), kind="total"),
        ]})
    text = []
    for lz, s in subs:
        share = _d(s.get("share") or "1")
        part = "all" if share == 1 else f"{share * 100:.0f}%"
        # B58(a): under a short-term head lease there is no right-of-use asset to classify by
        by = "" if s.get("fixed") else " by reference to the right-of-use asset (IFRS 16.B58)"
        line = (f"{lz['code']} {lz['name']}: {part} of the space {'was' if s.get('ended') else 'is'} sublet to {s['sublessee']} from {s['start']} to {s['endDate']}, "
                f"classified as {'an' if s['classification'] == 'operating' else 'a'} {s['classification']} lease{by}. {s.get('basis') or ''}")
        if s.get("override"):
            line += f" Komputy suggested {s['suggested']}; management classified it as {s['classification']}: {s['override']}"
        if s.get("ended"):
            line = line.strip() + f" It ended early on {s['ended']}" + (
                ", and the net investment on that day became the carrying amount of the right-of-use asset that came back (IFRS 16.80(a))."
                if s["classification"] == "finance" else ", and the rent accrued or received ahead went to income (IFRS 16.87).")
        text.append(line.strip())
    text.append("A finance sublease's net investment is measured at the discount rate of the head lease (IFRS 16.68). The head lease's "
                "liability is unchanged by a sublease: it stays in lease liabilities and its maturity analysis.")
    if category:
        text.append(f"Sublease income, finance income and gains or losses are presented in the {category} category (IFRS 18.53(c), 54, B46-B47).")
    return {"id": "subleases", "title": "Subleases: the company as lessor", "refs": "IFRS 16.53(f), 89-97, B58", "text": text, "tables": tables}


def transition18(x18: dict, prior_end: str, db: dict, before: dict, cb: list[Decimal]) -> dict:
    """IFRS 18.C3: the lease part of the reconciliation of the comparative year's profit or loss line items."""
    cat = x18["categories"]

    def where(k: str) -> str:
        return ifrs18.CATEGORY[cat.get(k, "operating")]

    rows = [
        {"label": "Depreciation of right-of-use assets", "values": ["Operating expenses", where("depreciation"), m2(sum(db.values(), D0))]},
        {"label": "Interest on lease liabilities", "values": ["Finance costs", where("interest"), m2(before["liab"]["interest"])]},
        {"label": "Short-term and low-value lease expense", "values": ["Operating expenses", where("short_term"), m2(before["pl"]["short_term"] + before["pl"]["low_value"])]},
        {"label": "(Gain) or loss on modifications and early ends", "values": ["Other gains and losses", where("gainLoss"), m2(-before["pl"]["gainLoss"])]},
    ]
    text = [
        f"IFRS 18 is applied from the year beginning {x18['from']}" + (", earlier than required (IFRS 18.C1)." if x18["early"] else "."),
        "It is applied retrospectively, so the comparative year is restated (IFRS 18.C2). The amounts recognised for leases do not change: only the category in which they are presented.",
        f"Use these lines in the reconciliation of each profit or loss line item for the year to {prior_end} (IFRS 18.C3). The 'previously presented' captions are the usual ones: replace them with your own.",
        f"Interest paid on leases in that year ({m2(cb[1])}) is presented in {ACTIVITY18[x18['cashFlows']['interest']]}; if it was in operating activities before, it moves.",
    ]
    return {"id": "ifrs18", "title": "First application of IFRS 18: lease amounts", "refs": "IFRS 18.C1-C3; IFRS 16.49", "text": text,
            "tables": [{"columns": ["", "Previously presented in", "Under IFRS 18", f"Year to {prior_end}"], "rows": rows}]}


def checklist18(x18: dict | None, applies: bool) -> list[dict]:
    if not x18:
        return []

    def inc(item: str, lbl: str, refs: str) -> dict:
        return {"item": item, "label": lbl, "refs": refs, "status": "included", "note": ""}

    if not applies:
        return [inc("ias8_new_standards", f"IFRS 18 issued but not yet effective (applies from {x18['from']})", "IAS 8.30-31")]
    out = [
        inc("ifrs18_categories", "Lease income and expenses in the IFRS 18 categories", "IFRS 18.47, 52, 61, B54(c); IFRS 16.49"),
        inc("ifrs18_cash", "Lease cash flows classified under the amended IAS 7", "IAS 7.17(e), 34A-34D"),
        {"item": "ifrs18_by_nature", "label": "Right-of-use depreciation in the by-nature note, if expenses are presented by function", "refs": "IFRS 18.83(a)(i)",
         "status": "manual", "note": "Add the depreciation in the lease notes to your single note"},
    ]
    if x18["early"]:
        out.append(inc("ifrs18_early", "Disclose that IFRS 18 is applied early", "IFRS 18.C1"))
    if x18["firstYear"]:
        out.append(inc("ifrs18_transition", "Reconciliation of the comparative year on first application", "IFRS 18.C3"))
    return out


def workbook(pack: dict[str, Any]) -> bytes:
    """The notes as an Excel workbook: one sheet of notes (numbers as numbers), one checklist."""
    import xlsxwriter

    buf = io.BytesIO()
    wb = xlsxwriter.Workbook(buf, {"in_memory": True})
    h1 = wb.add_format({"bold": True, "font_size": 14})
    h2 = wb.add_format({"bold": True, "font_size": 11, "top": 1})
    ref = wb.add_format({"italic": True, "font_color": "#666666"})
    wrap = wb.add_format({"text_wrap": True, "valign": "top"})
    head = wb.add_format({"bold": True, "bottom": 1, "text_wrap": True, "align": "right"})
    num = wb.add_format({"num_format": '#,##0.00;(#,##0.00);"-"'})
    numb = wb.add_format({"num_format": '#,##0.00;(#,##0.00);"-"', "bold": True, "top": 1})
    bold = wb.add_format({"bold": True})
    ws = wb.add_worksheet("Notes")
    ws.set_column(0, 0, 52)
    ws.set_column(1, 12, 16)
    r = 0
    ws.write(r, 0, f"Leases: notes to the financial statements, {pack['periodEnd']}", h1)
    r += 1
    ws.write(r, 0, f"Amounts in {pack['currency']}. Prepared by Komputy from the approved lease schedules under {'IFRS for SMEs Section 20' if pack.get('framework') == 'IFRS for SMEs' else 'IFRS 16'}.", ref)
    r += 2
    for w in pack["warnings"]:
        ws.merge_range(r, 0, r, 6, f"Check: {w}", wrap)
        ws.set_row(r, 30)
        r += 1
    for i, n in enumerate(pack["notes"], 1):
        r += 1
        ws.write(r, 0, f"{i}. {n['title']}", h2)
        ws.write(r, 1, n["refs"], ref)
        r += 1
        for t in n["text"]:
            ws.merge_range(r, 0, r, 6, t, wrap)
            ws.set_row(r, 15 * max(1, len(t) // 110 + 1))
            r += 1
        for t in n["tables"]:
            if t.get("title"):
                ws.write(r, 0, t["title"], bold)
                r += 1
            for c, h in enumerate(t["columns"][1:], 1):
                ws.write(r, c, h, head)
            r += 1
            for row in t["rows"]:
                total = row.get("kind") in ("total", "heading")
                ws.write(r, 0, row["label"], bold if total else None)
                for c, v in enumerate(row["values"], 1):
                    try:
                        ws.write_number(r, c, float(v), numb if total else num)
                    except ValueError:
                        ws.write(r, c, v, ref)
                r += 1
            r += 1
    cl = wb.add_worksheet("Checklist")
    cl.set_column(0, 0, 50)
    cl.set_column(1, 1, 16)
    cl.set_column(2, 3, 34)
    for c, h in enumerate(["Disclosure", "Paragraph", "In this pack", "Note"]):
        cl.write(0, c, h, bold)
    for i, it in enumerate(pack["checklist"], 1):
        cl.write_row(i, 0, [it["label"], it["refs"], "Yes" if it["status"] == "included" else "No", it["note"]])
    wb.close()
    return buf.getvalue()
