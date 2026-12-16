"""IFRS for SMEs 20.8 the other way round: the two sides agree to change a finance lease and a reviewer says it is an
operating lease from then. The revised agreement is a new agreement over its term (Module 20): the asset and what is owed
come off the books that day with the difference in profit or loss, and what is left to pay is expensed."""

from decimal import Decimal

import pytest

from komputy_workers.leases import fx, sme
from komputy_workers.leases.disclosures import SME_ITEMS, build_smes
from komputy_workers.leases.domain.engine import contract_flows

from .test_sme_changes import SUB, TERMS, balanced, first, months, net, world  # noqa: F401

D = Decimal
SHORTER = {"event": "modification", "effectiveDate": "2026-07-01", "newEndDate": "2027-06-30", "newAmount": "800"}


@pytest.fixture
def lease(world, monkeypatch):  # noqa: F811
    """A finance lease whose terms a reviewer looks at again once the change is approved."""
    world.decision, world.facts = "finance", {}

    async def treatment(*a):
        return "operating" if world.facts.get("changeFrom") or world.decision == "operating" else "capitalised"

    monkeypatch.setattr(sme, "treatment_of", treatment)

    def release(n=2, **facts):
        world.facts = {**world.facts, "changeFrom": n, **facts}

    world.release = release
    return world


def row(b, month):
    return next(r for r in b["rows"] if r["month"] == month)


def charged(b):
    """Everything in profit or loss over the life of the lease."""
    accounts = ("interest_expense", "depreciation_expense", "modification_gain_loss", "lease_expense", "impairment_loss")
    return sum((net(b["journals"], a) for a in accounts), D(0))


@pytest.mark.parametrize("timing", ["advance", "arrears"])
def test_it_comes_off_the_balance_sheet_on_the_day_of_the_change(lease, timing):
    lease.vs = [first(terms={**TERMS, "paymentRule": {**TERMS["paymentRule"], "timing": timing}})]
    was = lease.books()
    lease.approve(**SHORTER)
    lease.release()
    b = lease.books()
    balanced(b["journals"])
    assert b["treatment"] == "operating" and b["ok"]
    assert (b["classification"]["class"], b["classification"]["changeFrom"], b["classification"]["changeDate"]) == ("finance", 2, "2026-07-01")
    keys = ("interest", "depreciation", "payments", "liabClosing", "rouClosing")
    for r in was["rows"]:  # nothing before the change is restated
        if r["month"] < "2026-07":
            assert [row(b, r["month"])[k] for k in keys] == [r[k] for k in keys]
    june, july = row(b, "2026-06"), row(b, "2026-07")
    assert (july["derecognised"], july["rouDerecognised"]) == (june["liabClosing"], june["rouClosing"])
    gain = D(june["liabClosing"]) - D(june["rouClosing"])
    assert gain == -net(b["journals"], "modification_gain_loss", "2026-07") and abs(D(july["gainLoss"]) - gain) <= D("0.01")
    assert july["payments"] == july["interest"] == july["liabClosing"] == july["rouClosing"] == "0.00"
    assert b["rows"][-1]["month"] == "2027-06" and all(r["liabClosing"] == r["rouClosing"] == "0.00" for r in b["rows"] if r["month"] > "2026-06")
    rent = months(b["journals"])  # 12 rents of 800, spread over 365 days
    assert min(rent) == "2026-07" and max(rent) == "2027-06" and sum(rent.values()) == 9600 and rent["2026-07"] == (D(9600) * 31 / 365).quantize(D("0.01"))
    assert -net(b["journals"], "cash_payable") == 18 * 1000 + 9600 == charged(b)


def test_index_rises_are_contingent_before_it_and_rent_after_it(lease):
    lease.approve(event="index", effectiveDate="2026-01-01", newAmount="1100")
    lease.approve(**SHORTER)
    lease.release(n=3)
    lease.approve(event="index", effectiveDate="2027-01-01", newAmount="900")
    b = lease.books()
    balanced(b["journals"])
    contingent = months([j for j in b["journals"] if j["memo"] == sme.CONTINGENT])
    assert contingent == {f"2026-{m:02d}": 100 for m in range(1, 7)}
    assert sum(months(b["journals"]).values()) == 600 + 6 * 800 + 6 * 900
    assert -net(b["journals"], "cash_payable") == 12 * 1000 + 6 * 1100 + 6 * 800 + 6 * 900 == charged(b)


def test_a_later_change_spreads_only_the_new_agreement(lease):
    lease.approve(**SHORTER)
    lease.release()
    before = months(lease.books()["journals"])
    o = lease.approve(event="term", effectiveDate="2027-01-01", newEndDate="2028-06-30")
    assert o["segment"] is None and (o["expense"]["before"], o["expense"]["after"]) == (str(9600 - sum(v for k, v in before.items() if k < "2027")), str(9600 + 9600 - sum(v for k, v in before.items() if k < "2027")))
    b = lease.books()
    balanced(b["journals"])
    after = months(b["journals"])
    assert all(after[k] == before[k] for k in before if k < "2027") and sum(after.values()) == 24 * 800 and b["rows"][-1]["month"] == "2028-06"
    lease.approve(event="termination", effectiveDate="2027-07-01", terminationPenalty="250")
    b = lease.books()
    balanced(b["journals"])
    assert sum(months(b["journals"]).values()) == 12 * 800 + 250 and b["rows"][-1]["month"] == "2027-07"
    assert -net(b["journals"], "cash_payable") == 18000 + 9600 + 250 == charged(b)


def test_rent_that_follows_inflation_is_expensed_as_it_falls_due(lease):
    lease.approve(**SHORTER)
    lease.release(inflationLinked=True)
    b = lease.books()
    assert b["treatment"] == "operating_as_paid" and set(months(b["journals"]).values()) == {D(800)}


def test_the_asset_still_has_to_be_put_back_at_the_end(lease):
    lease.vs = [first(terms={**TERMS, "restorationEstimate": "5000"})]
    whole = lease.books()
    lease.approve(event="modification", effectiveDate="2026-07-01", newAmount="700")
    lease.release()
    b = lease.books()
    balanced(b["journals"])
    assert [r["provisionUnwind"] for r in b["rows"]] == [r["provisionUnwind"] for r in whole["rows"]]
    assert -net(b["journals"], "restoration_provision") == 5000


def test_space_sublet_goes_on_as_before(lease):
    lease.facts = {"economicLifeYears": 20}
    lease.approve(event="sublease", effectiveDate="2026-01-01", sublease=SUB)
    lease.approve(**SHORTER)
    lease.release(n=3)
    b = lease.books()
    balanced(b["journals"])
    assert -net(b["journals"], "sublease_income") == 18 * 400 == net(b["journals"], "sublease_cash")


def test_the_fair_value_at_the_start_still_sets_its_rate_until_then(lease):
    lease.facts = {"fairValue": "25000"}
    was = lease.books()
    lease.approve(**SHORTER)
    lease.release()
    b = lease.books()
    assert row(b, "2026-06")["liabClosing"] == row(was, "2026-06")["liabClosing"] and any("recorded at fair value" in r for r in b["classification"]["reasons"])


def test_komputy_suggests_it_but_only_a_reviewer_moves_the_books(lease):
    lease.facts = {"economicLifeYears": 4}
    assert lease.books()["classification"]["changes"] == []
    lease.approve(**SHORTER)
    b = lease.books()
    (x,) = b["classification"]["changes"]
    assert b["treatment"] == "capitalised" and (x["n"], x["from"], x["suggested"]) == (2, "2026-07-01", "operating")  # 1.0 of the 2.5 years left
    assert D(row(b, "2026-07")["liabClosing"]) > 0


def test_a_written_down_asset_comes_off_at_what_it_is_carried_at(lease):
    import copy
    from datetime import date

    from komputy_workers.leases.common import version_ns
    from komputy_workers.leases.domain import impairment

    v = lease.vs[0]
    rec, errs = impairment.measure({"basis": "worth", "amount": "9000", "method": "use"}, sme.own_inputs(lease.vs, None, "periodic"), "2026-03-31", "periodic", None, "USD")
    assert not errs
    lease.vs.append(version_ns(n=2, event="impairment", status="approved", effective_date=date(2026, 3, 31), terms={**copy.deepcopy(v.terms), "impairments": [rec]},
                               assessment=v.assessment, rate=v.rate))
    lease.approve(**SHORTER)
    lease.release(n=3)
    b = lease.books()
    balanced(b["journals"])
    assert row(b, "2026-03")["rouClosing"] == "9000.00" and row(b, "2026-07")["rouDerecognised"] == row(b, "2026-06")["rouClosing"]
    assert charged(b) == 18 * 1000 + 9600


def test_in_another_currency_nothing_is_left_behind(lease):
    lease.approve(**SHORTER)
    lease.release()
    b = lease.books()
    rates = {f"{y}-{m:02d}": (D("0.10") + D(m) / 1000, D("0.10") + D(m) / 1100) for y in (2025, 2026, 2027) for m in range(1, 13)}
    js = fx.translate(b["journals"], rates, "2026-12", "RWF")
    for a in ("lease_liability",):
        assert abs(sum((D(j["debit"]) - D(j["credit"]) for j in js if j["account"] == a), D(0))) < D("0.02")
    rows = fx.rows_from(js, b["rows"], "2026-12", D("0.1"))
    assert row({"rows": rows}, "2026-12")["liabClosing"] == row({"rows": rows}, "2026-12")["rouClosing"] == "0.00"


def test_the_notes_show_both_halves(lease):
    lease.approve(**SHORTER)
    lease.release()
    b = lease.books()
    paid: dict[str, D] = {}
    from types import SimpleNamespace

    for f in contract_flows(sme.operating_inputs(lease.vs, SimpleNamespace(decision="finance", facts=lease.facts))):
        paid[f.date[:7]] = paid.get(f.date[:7], D(0)) + f.amount
    assert min(paid) == "2026-07" and sum(paid.values()) == 9600
    lz = {"code": "L1", "name": "Shop", "assetClass": "property", "currency": "USD", "exempt": None, "was": "operating", "released": True, "moved": "2026-07-01", "rows": b["rows"],
          "expense": months(b["journals"]), "paid": paid, "rate": D("0.10"), "options": [], "indexLinked": False, "classification": b["classification"]}
    pack = build_smes([lz], "2026-12", 1, "USD", list(SME_ITEMS))
    note = {n["id"]: n for n in pack["notes"]}
    pl = {r["label"]: r["values"] for r in note["pl"]["tables"][0]["rows"]}
    assert D(pl["Operating lease payments recognised as an expense"][0]) == sum(v for k, v in months(b["journals"]).items() if k < "2027")
    assert pl["Operating lease payments recognised as an expense"][1] == "0.00" and D(pl["Depreciation of assets held under finance leases"][0]) > 0
    assert D(pl["Gain (-) or loss on finance leases changed or ended early"][0]) == -D(row(b, "2026-07")["gainLoss"])
    assert note["operating"]["tables"][0]["rows"][-1]["values"] == ["4800.00"] and note["finance_payments"]["tables"][0]["rows"][-1]["values"] == ["0.00"]
    assert (pack["leases"], pack["exemptLeases"]) == (0, 1)
    assert "is an operating lease from that date (20.8)" in " ".join(note["description"]["text"])
