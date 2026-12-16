"""IFRS for SMEs 20.8: the two sides agree to change an operating lease and a reviewer says it is a finance lease from then.
Module 20, Example 19: it stops being accounted for as an operating lease and the amended lease is a finance lease."""

from datetime import date
from decimal import Decimal
from types import SimpleNamespace

import pytest

from komputy_workers.leases import sme
from komputy_workers.leases.disclosures import SME_ITEMS, build_smes

from .test_sme_changes import balanced, first, months, net, world  # noqa: F401

D = Decimal
LONGER = {"event": "modification", "effectiveDate": "2026-07-01", "newEndDate": "2030-06-30", "newAmount": "1600"}


def reclassify(w, n=2, **facts):
    w.decision, w.facts = "operating", {"changeFrom": n, "changeRate": "0.12", **facts}


@pytest.mark.parametrize("exemption", ["none", "short_term"])
def test_it_goes_onto_the_balance_sheet_on_the_day_of_the_change(world, exemption):  # noqa: F811
    world.vs = [first(exemption)]
    world.approve(**LONGER)
    before = world.books()
    assert before["treatment"] == "operating" and not before["rows"]
    reclassify(world)
    b = world.books()
    balanced(b["journals"])
    assert b["treatment"] == "capitalised" and b["ok"] and b["classification"]["changeDate"] == "2026-07-01"
    was, now = months(before["journals"]), months(b["journals"])
    assert {k: v for k, v in was.items() if k < "2026-07"} == now  # what was expensed stays, and nothing is expensed as rent after it
    july = next(r for r in b["rows"] if r["month"] == "2026-07")
    annuity = sum(D(1600) / (1 + D("0.12") / 12) ** i for i in range(1, 49))
    pv = sum(D(1600) * D(1.12) ** (D(-i) / 12) for i in range(1, 49))
    assert min(annuity, pv) - 1 < D(july["additions"]) < max(annuity, pv) + 1
    # expensed by days: 36,000 x 546 / 1,095 = 17,950.68 of the 18,000 paid, so 49.32 is prepaid and goes into the asset
    assert D(july["rouAdditions"]) - D(july["additions"]) == 18000 - sum(now.values()) == D("49.32")
    assert all(D(r["liabClosing"]) == D(r["rouClosing"]) == 0 for r in b["rows"] if r["month"] < "2026-07")
    assert D(b["rows"][-1]["liabClosing"]) == D(b["rows"][-1]["rouClosing"]) == 0 and b["rows"][-1]["month"] == "2030-06"
    # over the whole lease, what is charged is what is paid
    cash = -net(b["journals"], "cash_payable")
    assert cash == 18 * 1000 + 48 * 1600 == net(b["journals"], "lease_expense") + sum(D(r["interest"]) + D(r["depreciation"]) for r in b["rows"])


def test_the_fair_value_on_that_day_caps_it(world):  # noqa: F811
    world.approve(**LONGER)
    reclassify(world, changeFairValue="50000")
    b = world.books()
    july = next(r for r in b["rows"] if r["month"] == "2026-07")
    assert abs(D(july["additions"]) - 50000) < D("0.05") and b["classification"]["changeAtFairValue"] and D(b["classification"]["changeRate"]) > D("0.12")
    assert D(b["rows"][-1]["liabClosing"]) == 0
    reclassify(world, changeFairValue="500000")
    assert not world.books()["classification"]["changeAtFairValue"]


def test_rent_expensed_as_it_falls_due_before_the_change(world):  # noqa: F811
    world.approve(event="index", effectiveDate="2026-01-01", newAmount="1050")
    world.approve(**LONGER)
    reclassify(world, n=3, inflationLinked=True)
    b = world.books()
    balanced(b["journals"])
    m = months(b["journals"])
    assert [m[k] for k in ("2025-12", "2026-01", "2026-06")] == [1000, 1050, 1050] and max(m) == "2026-06"
    july = next(r for r in b["rows"] if r["month"] == "2026-07")
    assert july["rouAdditions"] == july["additions"]


def test_later_changes_follow_the_finance_lease(world, monkeypatch):  # noqa: F811
    world.approve(**LONGER)
    reclassify(world)

    async def treatment(*a):
        return "capitalised"

    monkeypatch.setattr(sme, "treatment_of", treatment)
    plain = world.books()
    o = world.approve(event="index", effectiveDate="2027-07-01", newAmount="1700")
    assert o["segment"]["liabAdj"] == "0.00" and o["journals"] == []
    b = world.books()
    balanced(b["journals"])
    assert [r["liabClosing"] for r in b["rows"]] == [r["liabClosing"] for r in plain["rows"]]
    assert sum(D(r.get("contingentRent") or 0) for r in b["rows"]) == 36 * 100
    o = world.approve(event="modification", effectiveDate="2028-01-01", newAmount="2000")
    dec = next(r for r in plain["rows"] if r["month"] == "2027-12")
    assert abs(D(o["segment"]["liabBefore"]) - D(dec["liabClosing"])) < D("0.02") and o["journals"]
    b = world.books()
    balanced(b["journals"])
    assert b["ok"] and D(b["rows"][-1]["liabClosing"]) == 0


def test_komputy_suggests_the_class_but_only_a_reviewer_moves_the_books(world):  # noqa: F811
    world.facts = {"economicLifeYears": 10}
    assert world.books()["classification"]["changes"] == []
    world.approve(**LONGER)
    c = world.books()
    (x,) = c["classification"]["changes"]
    assert c["treatment"] == "operating" and x["suggested"] == "operating" and "fair value on 1 Jul 2026" in x["reasons"][0]
    world.facts = {"economicLifeYears": 6}  # four years left of the four and a half the asset has
    c = world.books()
    (x,) = c["classification"]["changes"]
    assert c["treatment"] == "operating" and (x["n"], x["from"], x["suggested"]) == (2, "2026-07-01", "finance")
    assert "4.0 years left from 1 Jul 2026" in x["reasons"][0] and "4.5 years" in x["reasons"][0]


def test_only_an_agreed_change_counts(world):  # noqa: F811
    world.approve(event="index", effectiveDate="2026-07-01", newAmount="1100")
    reclassify(world)
    b = world.books()
    assert b["treatment"] == "operating" and b["classification"]["changes"] == []
    world.approve(**{**LONGER, "effectiveDate": "2026-08-01"})
    reclassify(world, n=3)
    world.decision = "finance"  # a finance lease from the start has nothing to reclassify
    assert next(r for r in world.books()["rows"] if r["month"] == "2025-01")["additions"] != "0.00"


def test_the_notes_split_it_at_the_change(world):  # noqa: F811
    world.approve(**LONGER)
    reclassify(world)
    b = world.books()
    lz = {"code": "L1", "name": "Shop", "assetClass": "property", "currency": "USD", "exempt": None, "was": "operating", "moved": "2026-07-01", "rows": b["rows"],
          "expense": months(b["journals"]), "paid": {}, "rate": D("0.12"), "options": [], "indexLinked": False, "classification": b["classification"]}
    pack = build_smes([lz], "2026-12", 1, "USD", list(SME_ITEMS))
    pl = {r["label"]: r["values"] for r in next(n for n in pack["notes"] if n["id"] == "pl")["tables"][0]["rows"]}
    assert pl["Operating lease payments recognised as an expense"] == ["5950.68", "12000.00"]  # 36,000 x 181 / 1,095
    assert D(pl["Depreciation of assets held under finance leases"][0]) > 0 and pl["Depreciation of assets held under finance leases"][1] == "0.00"
    text = " ".join(next(n for n in pack["notes"] if n["id"] == "description")["text"])
    assert "is a finance lease from that date (20.8)" in text


def test_the_rate_of_the_day_is_found_once_and_kept(world, monkeypatch):  # noqa: F811
    import asyncio

    from sqlalchemy import Column, MetaData, String, Table
    from sqlalchemy.dialects.postgresql import JSONB

    from komputy_workers.leases import common
    from komputy_workers.runtime import db

    world.approve(**LONGER)
    md, saved = MetaData(), []
    Table("lease_classifications", md, Column("lease_id", String), Column("facts", JSONB))
    monkeypatch.setattr(db, "metadata", md)

    async def rate(conn, lease, v):
        assert v.effective_date == date(2026, 7, 1)
        return {"value": "0.13"}

    monkeypatch.setattr(common, "revised_rate", rate)

    async def execute(q):
        saved.append(q.compile().params["facts"])

    row = SimpleNamespace(decision="operating", facts={"changeFrom": 2})
    conn, lease = SimpleNamespace(execute=execute), SimpleNamespace(id="l")
    got = asyncio.run(sme.pinned(conn, lease, world.vs, row))
    assert got.facts["changeRate"] == "0.13" and saved == [{"changeFrom": 2, "changeRate": "0.13"}]
    assert asyncio.run(sme.pinned(conn, lease, world.vs, got)) is got and len(saved) == 1
