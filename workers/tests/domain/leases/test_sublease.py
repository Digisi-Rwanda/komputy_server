"""Subleases (IFRS 16 B58, 67-68, 75-76, 81): the head lease goes on unchanged; a finance sublease swaps the sublet
share of the right-of-use asset for a net investment, an operating one earns straight-line income."""

import copy
from decimal import Decimal

from komputy_workers.leases.domain import sublease
from komputy_workers.leases.domain.engine import compute

HEAD = {
    "commencementDate": "2026-01-01", "endDate": "2030-12-31",
    "paymentRule": {"amount": "10000", "frequency": "monthly", "timing": "arrears"},
}
RATE = "0.08"


def chain(sub: dict, start: str) -> list[dict]:
    terms = copy.deepcopy(HEAD)
    rec = sublease.record(sub, start, HEAD, RATE, Decimal(75))
    terms["subleases"] = [rec]
    frac = sublease.rou_fraction(rec, [])
    return [
        {"start": HEAD["commencementDate"], "terms": HEAD, "rate": RATE, "event": "initial"},
        {"start": start, "terms": terms, "rate": RATE, "event": "sublease", "scopeDecrease": str(frac) if frac is not None else None},
    ]


def total(rows, col):
    return sum((Decimal(r[col]) for r in rows), Decimal(0))


def by_month(rows, m):
    return next(r for r in rows if r["month"] == m)


def test_a_sublease_for_the_rest_of_the_lease_is_a_finance_lease_and_replaces_the_asset():
    base = compute([{"start": HEAD["commencementDate"], "terms": HEAD, "rate": RATE, "event": "initial"}])
    sub = {"sublessee": "Tenant Ltd", "endDate": "2030-12-31", "amount": "11000", "frequency": "monthly", "timing": "arrears"}
    c = compute(chain(sub, "2027-01-01"))
    assert c.ok, [k for k in c.checks if not k["ok"]]
    rec = c.segments[-1].terms["subleases"][0]
    assert rec["classification"] == rec["suggested"] == "finance"

    # the head lease's liability is exactly as before (B58: the head lease remains in effect)
    assert [r["liabClosing"] for r in c.rows] == [r["liabClosing"] for r in base.rows]
    # the whole right-of-use asset is passed on: nothing left to depreciate after the sublease starts
    rou_before = Decimal(by_month(base.rows, "2026-12")["rouClosing"])
    jan = by_month(c.rows, "2027-01")
    assert Decimal(jan["rouDerecognised"]) == rou_before and jan["rouClosing"] == "0.00"
    assert total([r for r in c.rows if r["month"] >= "2027-01"], "depreciation") == 0

    # the net investment: 48 monthly receipts in arrears at the head lease's rate (68), checked independently
    i = Decimal("1.08") ** (Decimal(1) / 12) - 1
    ni0 = Decimal(11000) * (1 - (1 + i) ** -48) / i
    assert abs(Decimal(jan["subleaseAdditions"]) - ni0) < Decimal("0.01")
    assert Decimal(jan["subleaseGain"]) == Decimal(jan["subleaseAdditions"]) - rou_before
    # constant rate of return (75): income is the receipts less the net investment, and the receivable runs off
    assert total(c.rows, "subleaseFinanceIncome") == total(c.rows, "subleaseFinanceReceipts") - Decimal(jan["subleaseAdditions"])
    assert total(c.rows, "subleaseFinanceReceipts") == 48 * 11000
    assert c.rows[-1]["subleaseNetInvestment"] == "0.00"
    first = Decimal(jan["subleaseAdditions"]) * i
    assert abs(Decimal(jan["subleaseFinanceIncome"]) - first) < Decimal("0.02")

    # the journals: the asset leaves, the receivable comes in, the difference is the gain
    js = [j for j in c.journals if j["month"] == "2027-01"]
    net = {}
    for j in js:
        net[j["account"]] = net.get(j["account"], Decimal(0)) + Decimal(j["debit"]) - Decimal(j["credit"])
    assert net["rou_cost"] == -rou_before
    assert -net["sublease_gain_loss"] == Decimal(jan["subleaseGain"])
    assert sum((Decimal(j["debit"]) - Decimal(j["credit"]) for j in c.journals), Decimal(0)) == 0


def test_a_short_sublease_of_part_of_the_space_is_operating_and_the_asset_stays():
    base = compute([{"start": HEAD["commencementDate"], "terms": HEAD, "rate": RATE, "event": "initial"}])
    sub = {"sublessee": "Shop", "endDate": "2027-12-31", "amount": "6000", "frequency": "monthly", "timing": "advance", "share": "0.5"}
    c = compute(chain(sub, "2027-01-01"))
    assert c.ok, [k for k in c.checks if not k["ok"]]
    rec = c.segments[-1].terms["subleases"][0]
    assert rec["classification"] == "operating"
    assert "25%" in rec["basis"]
    # nothing changes on the head lease: asset, depreciation and liability are as before
    for k in ("liabClosing", "rouClosing", "depreciation"):
        assert [r[k] for r in c.rows] == [r[k] for r in base.rows]
    # straight-line income (81): a year of rent, spread by day, received in advance
    assert total(c.rows, "subleaseIncome") == total(c.rows, "subleaseOperatingReceipts") == 72000
    assert by_month(c.rows, "2027-02")["subleaseIncome"] == f"{Decimal(72000) * 28 / 365:.2f}"
    assert c.rows[-1]["subleaseAccrued"] == "0.00"
    assert sum((Decimal(j["debit"]) - Decimal(j["credit"]) for j in c.journals), Decimal(0)) == 0


def test_the_user_can_classify_it_differently_with_a_reason():
    sub = {"sublessee": "Shop", "endDate": "2027-12-31", "amount": "6000", "frequency": "monthly", "timing": "advance",
           "classification": "finance", "classificationReason": "Fixed-price option to take over the head lease"}
    rec = sublease.record(sub, "2027-01-01", HEAD, RATE, Decimal(75))
    assert rec["classification"] == "finance" and rec["suggested"] == "operating" and rec["override"].startswith("Fixed-price")


def test_the_form_refuses_a_sublease_beyond_the_head_lease_and_too_much_space():
    ok = {"sublessee": "A", "endDate": "2028-12-31", "amount": "100", "frequency": "monthly", "timing": "arrears", "share": "0.6"}
    assert sublease.errors(ok, "2027-01-01", HEAD, []) == {}
    assert "B37(c)" in sublease.errors({**ok, "endDate": "2031-06-30"}, "2027-01-01", HEAD, [])["subleaseEnd"]
    other = sublease.record({**ok, "sublessee": "B"}, "2027-01-01", HEAD, RATE, Decimal(75))
    assert "share" in sublease.errors(ok, "2027-06-01", HEAD, [other])
    assert "classification" in sublease.errors({**ok, "classification": "finance"}, "2027-01-01", HEAD, [])


def test_in_another_currency_the_net_investment_is_retranslated_and_the_asset_leaves_at_its_own_rate():
    from komputy_workers.leases import fx

    sub = {"sublessee": "Tenant Ltd", "endDate": "2030-12-31", "amount": "11000", "frequency": "monthly", "timing": "arrears"}
    c = compute(chain(sub, "2027-01-01"))
    months = sorted({r["month"] for r in c.rows})
    # the currency weakens from 2.0 to 3.0 over two years, then stays
    rates = {m: (Decimal("2.0") + Decimal(min(i, 24)) / 24, Decimal("2.0") + Decimal(min(i, 24)) / 24) for i, m in enumerate(months)}
    js = fx.translate(c.journals, rates, "2027-06", "EUR")
    for m in {j["month"] for j in js}:
        assert sum((Decimal(j["debit"]) - Decimal(j["credit"]) for j in js if j["month"] == m), Decimal(0)) == 0, m
    rows = fx.rows_from(js, c.rows, "2027-06", rates["2027-06"][0])
    jun = by_month(rows, "2027-06")
    native = Decimal(by_month(c.rows, "2027-06")["subleaseNetInvestment"])
    assert abs(Decimal(jun["subleaseNetInvestment"]) - native * rates["2027-06"][0]) <= Decimal("0.01")  # closing rate (IAS 21.23(a))
    jan = [j for j in js if j["month"] == "2027-01" and j["account"] == "rou_cost" and Decimal(j["credit"]) > 0]
    assert jan and by_month(rows, "2027-01")["rouClosing"] == "0.00"  # the whole asset left at its historical carrying amount
    assert any(j["kind"] == "fx" and j["account"] == "sublease_receivable" for j in js)


def test_the_notes_show_income_from_subleasing_and_the_lessor_disclosures():
    from komputy_workers.leases import disclosures

    sub = {"sublessee": "Tenant Ltd", "endDate": "2030-12-31", "amount": "11000", "frequency": "monthly", "timing": "arrears"}
    c = compute(chain(sub, "2027-01-01"))
    lz = {"code": "LSE-1", "name": "Office", "assetClass": "property", "currency": "USD", "exempt": None, "rows": c.rows,
          "expense": {}, "paid": {}, "rate": Decimal(RATE), "commencement": HEAD["commencementDate"], "options": [], "indexLinked": False,
          "subleases": c.segments[-1].terms["subleases"]}
    lz["subFuture"] = disclosures.sublease_future(c.rows, lz["subleases"], c.segments[0].start, "periodic", "2027-12")
    out = disclosures.build([lz], "2027-12", 1, "USD", {}, list(disclosures.ITEMS), "Kivu")
    notes = {n["id"]: n for n in out["notes"]}
    year = [r for r in c.rows if r["month"].startswith("2027")]
    income = total(year, "subleaseFinanceIncome")
    pl = {r["label"]: r["values"] for r in notes["pl"]["tables"][0]["rows"]}
    assert pl["Income from subleasing"] == [f"{income:.2f}", "0.00"]
    assert next(x for x in out["checklist"] if x["item"] == "sublease_income")["status"] == "included"
    s = notes["subleases"]
    assert "finance lease" in s["text"][0] and "B58" in s["text"][0]
    earned = {r["label"]: r["values"] for r in s["tables"][0]["rows"]}
    assert earned["Income from subleasing (IFRS 16.53(f))"] == [f"{income:.2f}", "0.00"]
    fin = next(t for t in s["tables"] if t["title"].startswith("Finance subleases"))
    last = {r["label"]: r["values"][0] for r in fin["rows"]}
    assert last["Net investment in finance subleases"] == by_month(c.rows, "2027-12")["subleaseNetInvestment"]
    assert last["Total undiscounted rent to be received"] == f"{36 * 11000:.2f}"
    rou = {r["label"]: r["values"] for r in notes["rou"]["tables"][0]["rows"]}
    assert rou["Closing carrying amount"][-1] == "0.00" and Decimal(rou["Passed to finance subleases"][-1]) < 0
