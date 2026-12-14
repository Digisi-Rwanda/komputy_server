"""IFRS 16 notes: built from real engine schedules, every table adds up and ties to the balances."""

from decimal import Decimal

from komputy_workers.leases.disclosures import ITEMS, bal_at, build, current_portion, workbook
from komputy_workers.leases.domain.engine import build_cash_flows, compute, exempt_expense


def _terms(start: str, end: str, amount: str) -> dict:
    return {
        "commencementDate": start, "endDate": end, "manualLines": [], "nonLeasePerPayment": "0", "separateNonLease": True,
        "prepaidBeforeCommencement": "0", "initialDirectCosts": "0", "incentivesReceived": "0", "restorationEstimate": "0",
        "paymentRule": {"amount": amount, "frequency": "monthly", "timing": "arrears", "rentFreeMonths": 0, "escalation": {"type": "none"}},
    }


def _lease(code: str, cls: str, start: str, end: str, amount: str, rate: str = "0.09") -> dict:
    c = compute([{"start": start, "terms": _terms(start, end, amount), "rate": rate, "event": "initial"}])
    assert c.ok
    return {"code": code, "name": code, "assetClass": cls, "currency": "RWF", "exempt": None, "rows": [dict(r) for r in c.rows], "expense": {},
            "rate": Decimal(rate), "commencement": start, "options": [{"kind": "extension", "reasonablyCertain": False}] if code == "L1" else [], "indexLinked": code == "L2"}


def _short(code: str, start: str, end: str, amount: str) -> dict:
    exp: dict[str, Decimal] = {}
    for j in exempt_expense(_terms(start, end, amount)):
        if j["account"] == "lease_expense":
            exp[j["month"]] = exp.get(j["month"], Decimal(0)) + Decimal(j["debit"]) - Decimal(j["credit"])
    paid: dict[str, Decimal] = {}
    for f in build_cash_flows(_terms(start, end, amount)):
        paid[f.date[:7]] = paid.get(f.date[:7], Decimal(0)) + f.amount
    return {"code": code, "name": code, "assetClass": "vehicles", "currency": "RWF", "exempt": "short_term", "rows": [], "expense": exp, "paid": paid,
            "rate": None, "commencement": start, "options": [], "indexLinked": False}


def _n(v: str) -> Decimal:
    return Decimal(v)


def _note(pack: dict, nid: str) -> dict:
    return next(n for n in pack["notes"] if n["id"] == nid)


def _val(table: dict, label: str, col: int = 0) -> Decimal:
    return _n(next(r for r in table["rows"] if r["label"] == label)["values"][col])


def test_notes_add_up() -> None:
    leases = [
        _lease("L1", "property", "2024-07-01", "2029-06-30", "1000000"),
        _lease("L2", "vehicles", "2026-03-01", "2028-02-29", "250000", "0.11"),
        _short("S1", "2026-06-01", "2027-03-31", "40000"),
    ]
    pack = build(leases, "2026-12", 1, "RWF", {"shortTermClasses": ["vehicles"], "lowValueElection": False}, list(ITEMS), "Acme Ltd")
    assert pack["periodEnd"] == "2026-12-31" and pack["priorPeriodEnd"] == "2025-12-31" and not pack["warnings"]

    rou = _note(pack, "rou")["tables"]
    for t in rou:  # opening + additions + modifications - depreciation = closing, per class and in total
        for c in range(len(t["columns"]) - 1):
            o, a, m, d, cl = (_n(r["values"][c]) for r in t["rows"])
            assert abs(o + a + m + d - cl) <= Decimal("0.02"), (t["title"], c)
    assert _val(rou[0], "Additions", 1) > 0 and _val(rou[0], "Additions", 0) == 0  # the vehicle came in this year, property didn't

    liab = _note(pack, "liabilities")["tables"][0]
    for c in (0, 1):
        o, a, i, p, m, cl, cur, non = (_n(r["values"][c]) for r in liab["rows"])
        assert abs(o + a + i + p + m - cl) <= Decimal("0.02") and cur + non == cl and cur > 0

    mat = _note(pack, "maturity")["tables"][0]
    assert _val(mat, "Lease liabilities") == _val(liab, "Closing")
    assert _val(mat, "Total undiscounted lease payments") > _val(mat, "Lease liabilities")
    assert _val(mat, "Within 1 year") == Decimal("15000000.00")  # 12 x 1,000,000 + 12 x 250,000

    pl = _note(pack, "pl")["tables"][0]
    assert _val(pl, "Interest on lease liabilities") == _val(liab, "Interest")
    assert _val(pl, "Depreciation of right-of-use assets") == -sum(_val(t, "Depreciation", len(t["columns"]) - 2) for t in rou[:1])
    assert _val(pl, "Short-term lease expense") == Decimal("281578.95")  # 214 of 304 days of 10 x 40,000, straight line
    assert next(r for r in pl["rows"] if r["label"].startswith("Variable"))["values"] == ["0.00", "0.00"]  # none resolved at month-end
    assert next(r for r in pl["rows"] if r["label"].startswith("Income from subleasing"))["values"] == ["0.00", "0.00"]  # no subleases

    cash = _note(pack, "cash")["tables"][0]
    assert _val(cash, "Short-term and low-value lease payments") == Decimal("280000.00")  # 7 payments in arrears, Jun-Dec
    assert _val(cash, "Total cash outflow for leases") == -_val(liab, "Lease payments") + Decimal("280000.00")
    assert "120000.00" in _note(pack, "commitments")["text"][0]  # payments still due Jan-Mar 2027

    text = " ".join(_note(pack, "policy")["text"] + _note(pack, "judgements")["text"])
    assert "12 months or less of vehicles" in text and "11.00%" in text and "1 lease has extension" in text and "change with an index" in text
    status = {c["item"]: c["status"] for c in pack["checklist"]}
    assert status["maturity_analysis"] == "included" and status["sublease_income"] == "included"  # Komputy records subleases


def test_current_portion_ignores_leases_not_yet_started() -> None:
    l1, l2 = _lease("L1", "property", "2024-07-01", "2029-06-30", "1000000"), _lease("L2", "vehicles", "2026-03-01", "2028-02-29", "250000")
    assert current_portion(l2["rows"], "2025-12") == 0  # signed, not started: no liability, no current portion
    both = _val(_note(build([l1, l2], "2026-12", 1, "RWF", {}, []), "liabilities")["tables"][0], "Due within 12 months (current)", 1)
    alone = _val(_note(build([l1], "2026-12", 1, "RWF", {}, []), "liabilities")["tables"][0], "Due within 12 months (current)", 1)
    assert both == alone > Decimal("8000000")  # Dec 2025: 12 x 1,000,000 less a year's interest on L1 only
    near_end = current_portion(l1["rows"], "2029-01")
    assert near_end == bal_at(l1["rows"], "2029-01", "liabClosing")  # last 5 months: all of it is current


def test_mid_year_and_currency_warnings_and_workbook() -> None:
    l1 = _lease("L1", "property", "2024-07-01", "2029-06-30", "1000000")
    l1["currency"] = "USD"
    pack = build([l1], "2026-09", 1, "RWF", {}, ["maturity_analysis", "new_item_from_rulebook"])
    assert len(pack["warnings"]) == 2
    assert [c["status"] for c in pack["checklist"]] == ["included", "manual"]
    raw = workbook(pack)
    assert raw[:2] == b"PK" and len(raw) > 4000


def test_no_leases() -> None:
    pack = build([], "2026-12", 1, "RWF", {}, list(ITEMS))
    assert _val(_note(pack, "liabilities")["tables"][0], "Closing") == 0
    assert "does not use the short-term lease exemption" in " ".join(_note(pack, "policy")["text"])


def test_smes_notes() -> None:
    from komputy_workers.leases.disclosures import SME_ITEMS, build_smes

    fin = _lease("F1", "vehicles", "2026-01-01", "2030-12-31", "500000")
    fin["classification"] = {"class": "finance", "decided": True}
    op = _short("O1", "2025-01-01", "2034-12-31", "2000000")
    op.update(exempt="operating", assetClass="property", classification={"class": "operating", "decided": False})
    pack = build_smes([fin, op], "2026-12", 1, "RWF", list(SME_ITEMS), "Acme Ltd")
    assert pack["framework"] == "IFRS for SMEs" and pack["leases"] == 1 and pack["exemptLeases"] == 1
    assert any("not yet confirmed" in w for w in pack["warnings"])
    fp = _note(pack, "finance_payments")["tables"][0]
    assert _val(fp, "Not later than one year") == Decimal("6000000.00")
    assert _val(fp, "Finance lease obligations") == _val(_note(pack, "finance")["tables"][1], "Finance lease obligations")
    opp = _note(pack, "operating")["tables"][0]
    assert _val(opp, "Not later than one year") == Decimal("24000000.00")
    assert _val(opp, "Later than five years") == Decimal("72000000.00")  # Jan 2032 to Dec 2034, 36 payments
    pl = _note(pack, "pl")["tables"][0]
    assert abs(_val(pl, "Operating lease payments recognised as an expense") - Decimal("240000000") * 365 / 3652) < Decimal("1")  # straight line by day
    assert _val(pl, "Operating lease payments recognised as an expense", 1) > 0  # 2025 comparative
    assert all(c["status"] == "included" for c in pack["checklist"])
    assert "Section 20" in _note(pack, "policy")["text"][0]
    assert workbook(pack)[:2] == b"PK"


def test_variable_rent_reaches_profit_or_loss_and_cash() -> None:
    """53(e) and 53(g): bank payments resolved as variable rent at month-end are an expense, and lease cash, of their year."""
    l1 = {**_lease("L1", "property", "2024-07-01", "2029-06-30", "1000000"), "variable": {"2026-03": Decimal("150000.00"), "2025-11": Decimal("40000.00")}}
    s1 = {**_short("S1", "2026-06-01", "2027-03-31", "40000"), "variable": {"2026-08": Decimal("5000.00")}}  # an exempt lease's turnover rent too
    pack = build([l1, s1], "2026-12", 1, "RWF", {"shortTermClasses": ["vehicles"], "lowValueElection": False}, list(ITEMS), "Acme Ltd")
    pl = _note(pack, "pl")["tables"][0]
    assert next(r for r in pl["rows"] if r["label"].startswith("Variable"))["values"] == ["155000.00", "40000.00"]
    cash = _note(pack, "cash")["tables"][0]
    assert _val(cash, "Variable lease payments") == Decimal("155000.00") and _val(cash, "Variable lease payments", 1) == Decimal("40000.00")
    principal, interest, exempt = (_val(cash, x) for x in ("Principal portion of lease payments", "Interest portion of lease payments", "Short-term and low-value lease payments"))
    assert _val(cash, "Total cash outflow for leases") == principal + interest + exempt + Decimal("155000.00")
    assert {c["item"]: c["status"] for c in pack["checklist"]}["variable_expense"] == "included"
