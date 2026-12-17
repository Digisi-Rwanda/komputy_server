"""IFRS for SMEs: a sale and leaseback after the sale. A change of class (20.8) leaves the profit measured at the sale; a
change to the term moves when the rest of what was deferred is released; and a sale with a price to buy the asset back
was never a sale (23.51), so the proceeds are a loan as IFRS 16.103 books it."""

from decimal import Decimal

import pytest

from komputy_workers.leases import disclosures
from komputy_workers.leases.common import validate_version

from .test_sme_changes import TERMS, balanced, first, net, world  # noqa: F401

D = Decimal
SALE = {"isSale": True, "carryingAmount": "25000", "fairValue": "40000", "proceeds": "40000"}
SHORTER = {"event": "modification", "effectiveDate": "2026-07-01", "newEndDate": "2027-06-30", "newAmount": "800"}


def _gain(b, until="9999-12"):
    return -sum((net([j], "slb_gain") for j in b["journals"] if j["month"] <= until), D(0))


@pytest.fixture
def sold(world):  # noqa: F811
    world.vs = [first(terms={**TERMS, "saleLeaseback": SALE})]
    return world


def test_a_finance_leaseback_that_becomes_an_operating_lease(sold):
    sold.decision = "finance"
    was = sold.books()
    sold.approve(**SHORTER)
    sold.facts = {"changeFrom": 2}
    b = sold.books()
    balanced(b["journals"])
    assert b["ok"] and b["treatment"] == "operating" and b["classification"]["changeFrom"] == 2
    m = b["classification"]["saleLeaseback"]
    assert (m["leaseback"], m["deferredGain"]) == ("finance", "15000.00")  # measured once, at the sale (20.33)
    assert _gain(b, "2026-06") == _gain(was, "2026-06")  # nothing before the change moves
    assert _gain(b) == D("15000.00") and net(b["journals"], "slb_deferred_gain") == 0
    assert not [j for j in b["journals"] if j["account"] == "slb_gain" and j["month"] > "2027-06"]  # none after the lease ends
    assert "changes" in b["classification"] and b["classification"]["changes"][0]["n"] == 2  # offered to the reviewer
    note = disclosures.sme_slb_note([{"code": "L", "name": "Shop", "commencement": "2025-01-01", "classification": b["classification"]}],
                                    "2025-01-01", "2026-12-31", "USD")
    assert "became an operating lease on 2026-07-01" in note["text"][0]


def test_an_operating_leaseback_that_becomes_a_finance_lease(sold):
    sold.vs[0].terms["saleLeaseback"] = {**SALE, "proceeds": "45000"}  # 5,000 over fair value, deferred (20.34)
    sold.decision = "operating"
    sold.approve(event="modification", effectiveDate="2026-07-01", newEndDate="2029-12-31", newAmount="1500")
    sold.facts = {"changeFrom": 2}
    b = sold.books()
    balanced(b["journals"])
    assert b["ok"] and b["treatment"] == "capitalised" and b["classification"]["changeFrom"] == 2
    m = b["classification"]["saleLeaseback"]
    assert (m["leaseback"], m["recognised"], m["deferredGain"]) == ("operating", "15000.00", "5000.00")
    assert _gain(b) == D("20000.00")
    rows = b["rows"]
    july = next(r for r in rows if r["month"] == "2026-07")
    assert rows[-1]["month"] == "2029-12" and rows[-1]["slbDeferred"] == "0.00"
    # 18 months of 5000/36 before the change; the rest over the 42 months from July 2026
    assert D(july["slbDeferred"]) == D("5000.00") - D("2500.00") - (D("2500.00") / 42).quantize(D("0.01"))


def test_a_leaseback_that_ends_early_releases_the_rest_that_month(sold):
    sold.decision = "finance"
    sold.approve(event="termination", effectiveDate="2026-07-01", terminationPenalty="500")
    b = sold.books()
    balanced(b["journals"])
    assert _gain(b) == D("15000.00")
    assert _gain(b, "2026-07") - _gain(b, "2026-06") == D("15000.00") - D("7500.00")  # 18 months released, the rest at the end
    assert not [j for j in b["journals"] if j["account"] == "slb_gain" and j["month"] > "2026-07"]


def test_a_price_to_buy_it_back_makes_it_a_loan(sold):
    sold.vs[0].terms["saleLeaseback"] = {**SALE, "isSale": False, "repurchasePrice": "20000"}
    sold.decision = None
    b = sold.books()
    balanced(b["journals"])
    cl = b["classification"]
    assert b["ok"] and b["treatment"] == "capitalised" and cl["class"] == "financing" and "23.51" in cl["reasons"][0]
    assert (cl["saleLeaseback"]["repurchasePrice"], cl["saleLeaseback"]["recognised"]) == ("20000.00", "0.00")
    assert D(cl["saleLeaseback"]["effectiveRate"]) > 0
    js = b["journals"]
    assert not net(js, "depreciation_expense") and not net(js, "lease_liability") and not net(js, "slb_gain")  # no lease, no sale
    assert net(js, "slb_interest") > 0 and D(b["rows"][-1]["slbClosing"]) == 0  # the loan is repaid with interest
    note = disclosures.sme_slb_note([{"code": "L", "name": "Shop", "commencement": "2025-01-01", "classification": cl, "rows": b["rows"]}],
                                    "2026-01-01", "2026-12-31", "USD")
    assert "no sale is recognised" in note["text"][0] and "was owed on it at 2026-12-31" in note["text"][0]


@pytest.mark.asyncio
@pytest.mark.parametrize("is_sale, price, refused", [(True, "20000", "Answer No"), (False, "0", "enter the repurchase price"), (False, "20000", None)])
async def test_a_repurchase_price_and_whether_it_was_a_sale_go_together(sold, is_sale, price, refused):
    v = sold.vs[0]
    v.terms["saleLeaseback"] = {**SALE, "isSale": is_sale, "repurchasePrice": price}
    lease = type("L", (), {"currency": "USD", "tenant_id": "t", "id": "l", "name": "Shop", "counterparty_id": "c", "asset_class": "property"})()
    errs = await validate_version(None, lease, v, [v])
    assert (refused in errs.get("slb", "")) if refused else "slb" not in errs
