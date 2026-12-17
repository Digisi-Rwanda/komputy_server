"""IFRS for SMEs: changes to a lease and space sublet to others. A change counts from its date (20.8, Module 20), and a
sublease is an operating lease whose rent is income (20.25)."""

import asyncio
from datetime import date
from decimal import Decimal
from types import SimpleNamespace

import pytest

from komputy_workers.leases import common, events, rules, sme
from komputy_workers.leases.common import version_ns
from komputy_workers.leases.disclosures import SME_ITEMS, build_smes, finance_sublease_pv, sublease_future

D = Decimal
TERMS = {"commencementDate": "2025-01-01", "endDate": "2027-12-31", "paymentRule": {"amount": "1000", "frequency": "monthly", "timing": "arrears", "escalation": {"type": "none"}}}
SUB = {"sublessee": "Cafe", "endDate": "2027-06-30", "amount": "400", "frequency": "monthly", "timing": "advance", "share": "0.5"}


def first(exemption="none", terms=TERMS):
    return version_ns(n=1, event="initial", status="approved", terms=terms, assessment={"exemption": exemption}, rate={"value": "0.10"})


@pytest.fixture
def world(monkeypatch):
    """The form's preview without a database: an SME, with the facts and class the test sets."""
    w = SimpleNamespace(vs=[first()], facts={}, decision="operating")

    async def params(conn, key, on):
        return dict(sme.GUIDE) if key == "sme_lease_classification" else {"maxTermMonths": 12}

    async def entity(*a):
        return SimpleNamespace(currency="USD")

    async def framework(*a):
        return sme.SMES

    async def decision(*a):
        return SimpleNamespace(decision=w.decision, facts=w.facts)

    async def treatment(*a):
        return "operating" if w.decision == "operating" else "capitalised"

    async def periodic(*a):
        return "periodic"

    async def curve(*a):
        return {"value": "0.10", "source": "curve"}

    for target, fn in ((rules, {"params": params}), (common, {"entity_of": entity}), (sme, {"framework_of": framework, "decision_of": decision, "treatment_of": treatment}),
                       (events, {"day_count": periodic, "revised_rate": curve})):
        for name, f in fn.items():
            monkeypatch.setattr(target, name, f)
    lease = SimpleNamespace(currency="USD", tenant_id="t", id="l", name="Shop", counterparty_id="c", asset_class="property")

    def preview(**ev):
        p = SimpleNamespace(tenantId="t", event={"reason": "Addendum", **ev})
        return asyncio.run(events.smes_preview(None, p, lease, w.vs))

    def approve(**ev):
        o = preview(**ev)
        assert not o["errors"], o["errors"]
        d = o["draft"]
        w.vs.append(version_ns(n=d["n"], event=d["event"], status="approved", effective_date=date.fromisoformat(d["effectiveDate"]), terms=d["terms"],
                               assessment=d["assessment"], rate=d["rate"], termination_penalty=D(d["terminationPenalty"]) if d["terminationPenalty"] else None,
                               scope_decrease=D(d["scopeDecrease"]) if d.get("scopeDecrease") else None))
        return o

    w.preview, w.approve = preview, approve
    w.books = lambda: asyncio.run(sme.sme_books(None, w.vs, SimpleNamespace(decision=w.decision, facts=w.facts), "periodic"))
    return w


def net(js, account, month=None):
    return sum((D(j["debit"]) - D(j["credit"]) for j in js if j["account"] == account and (month is None or j["month"].startswith(month))), D(0))


def months(js, account="lease_expense"):
    out: dict[str, D] = {}
    for j in js:
        if j["account"] == account:
            out[j["month"]] = out.get(j["month"], D(0)) + D(j["debit"]) - D(j["credit"])
    return out


def balanced(js):
    for k in {(j["month"], j["kind"]) for j in js}:
        assert sum((D(j["debit"]) - D(j["credit"]) for j in js if (j["month"], j["kind"]) == k), D(0)) == 0, k


CHANGES = [
    {"event": "modification", "effectiveDate": "2026-07-01", "newAmount": "1600"},
    {"event": "index", "effectiveDate": "2026-07-01", "newAmount": "1050"},
    {"event": "term", "effectiveDate": "2026-07-01", "newEndDate": "2029-12-31"},
    {"event": "termination", "effectiveDate": "2026-07-01", "terminationPenalty": "500"},
]
PAID = {"modification": 18 * 1000 + 18 * 1600, "index": 18 * 1000 + 18 * 1050, "term": 60 * 1000, "termination": 18 * 1000 + 500}


@pytest.mark.parametrize("change", CHANGES, ids=lambda c: c["event"])
@pytest.mark.parametrize("exemption", ["none", "short_term", "low_value"])
def test_a_change_to_an_operating_lease_never_restates_the_past(world, change, exemption):
    world.vs = [first(exemption)]
    before = months(world.books()["journals"])
    o = world.approve(**change)
    assert o["segment"] is None and D(o["expense"]["after"]) >= 0  # nothing on the balance sheet, and no 12-month limit
    b = world.books()
    balanced(b["journals"])
    m = months(b["journals"])
    assert all(m[k] == before[k] for k in before if k < "2026-07")
    assert sum(m.values()) == PAID[change["event"]] == -net(b["journals"], "cash_payable")


def test_a_second_change_leaves_the_first_alone(world):
    world.approve(**CHANGES[0])
    before = months(world.books()["journals"])
    world.approve(event="modification", effectiveDate="2027-01-01", newAmount="2000")
    after = months(world.books()["journals"])
    assert all(after[k] == before[k] for k in before if k < "2027") and sum(after.values()) == 18000 + 6 * 1600 + 12 * 2000


@pytest.mark.parametrize("exemption", ["none", "low_value"])
def test_an_operating_lease_that_is_sublet(world, exemption):
    world.vs = [first(exemption)]
    own = months(world.books()["journals"])
    o = world.approve(event="sublease", effectiveDate="2026-01-01", sublease=SUB)
    rec = o["sublease"]
    assert rec["classification"] == "operating" and rec["fixed"] and rec["framework"] == "SMES" and "20.4" in rec["basis"]
    b = world.books()
    balanced(b["journals"])
    assert months(b["journals"]) == own  # the company's own lease doesn't change
    assert -net(b["journals"], "sublease_income") == 18 * 400 == net(b["journals"], "sublease_cash")
    world.approve(event="sublease_end", effectiveDate="2026-07-01", subleaseEnd={"index": 0, "fee": "50"})
    b = world.books()
    balanced(b["journals"])
    assert -net(b["journals"], "sublease_income") == 6 * 400 + 50 and months(b["journals"]) == own


def test_a_finance_lease_that_is_sublet_keeps_its_asset_and_liability(world):
    world.decision, world.facts = "finance", {"economicLifeYears": 10}
    plain = world.books()
    o = world.approve(event="sublease", effectiveDate="2026-01-01", sublease=SUB)
    assert "1.5 years of the asset's 10-year economic life" in o["sublease"]["basis"]
    b = world.books()
    balanced(b["journals"])
    for c in ("liabClosing", "rouClosing", "depreciation", "interest", "payments"):
        assert [r[c] for r in b["rows"]] == [r[c] for r in plain["rows"]]
    assert sum(D(r["subleaseIncome"]) for r in b["rows"]) == 18 * 400


def test_an_index_change_before_the_sublease_stays_contingent_rent(world):
    world.decision, world.facts = "finance", {"economicLifeYears": 10}
    plain = world.books()
    world.approve(event="index", effectiveDate="2025-07-01", newAmount="1100")
    world.approve(event="sublease", effectiveDate="2026-01-01", sublease=SUB)
    b = world.books()
    balanced(b["journals"])
    assert [r["liabClosing"] for r in b["rows"]] == [r["liabClosing"] for r in plain["rows"]]
    assert net(b["journals"], "lease_expense") == 30 * 100


def test_a_sublease_of_a_finance_lease_is_classified_against_the_asset(world):
    world.decision = "finance"
    ask = {"event": "sublease", "effectiveDate": "2026-01-01", "sublease": SUB}
    fv = {**SUB, "fairValue": "6500"}
    assert "economic life first" in world.preview(**ask)["errors"]["sublease"]
    world.facts = {"economicLifeYears": "1.8"}
    assert "fair value" in world.preview(**ask)["errors"]["fairValue"]  # a finance lease needs it for the rate (20.17)
    assert "20.5(c)" in world.preview(**{**ask, "sublease": fv})["sublease"]["basis"]
    world.facts = {"economicLifeYears": 10, "fairValue": "14000"}  # half of it is 7,000 and the rent is worth about 6,700
    o = world.preview(**{**ask, "sublease": fv})
    assert o["sublease"]["classification"] == "finance" and "20.5(d)" in o["sublease"]["basis"]
    world.facts = {"economicLifeYears": 10, "fairValue": "90000"}
    o = world.preview(**ask)
    assert not o["errors"] and o["sublease"]["classification"] == "operating" and not o["sublease"]["fixed"]
    mine = {**SUB, "classification": "finance", "classificationReason": "They take the risks"}
    assert "fair value" in world.preview(**{**ask, "sublease": mine})["errors"]["fairValue"]
    o = world.preview(**{**ask, "sublease": {**SUB, "fairValue": "6500", "classification": "operating", "classificationReason": "We keep the risks"}})
    assert (o["sublease"]["classification"], o["sublease"]["suggested"], o["sublease"]["override"]) == ("operating", "finance", "We keep the risks")
    assert "residual" in world.preview(**{**ask, "sublease": {**SUB, "fairValue": "7200"}})["errors"]["fairValue"]  # no more than the rent itself
    assert world.preview(**{**ask, "sublease": {**SUB, "endDate": "2030-01-01"}})["errors"]["subleaseEnd"]
    world.decision = "operating"
    assert "20.4" in world.preview(**{**ask, "sublease": {**mine, "fairValue": "6500"}})["errors"]["classification"]


def test_a_finance_sublease_passes_its_share_of_the_asset_on(world):
    world.decision, world.facts = "finance", {"economicLifeYears": "1.8"}
    plain = world.books()
    o = world.approve(event="sublease", effectiveDate="2026-01-01", sublease={**SUB, "fairValue": "6500"})
    s = o["sublease"]
    assert s["netInvestment"] == "6500.00" and D(s["rate"]) > 0  # the rate implicit in it makes the rent worth the fair value
    b = world.books()
    balanced(b["journals"])
    rows, before = {r["month"]: r for r in b["rows"]}, {r["month"]: r for r in plain["rows"]}
    gone = D(rows["2026-01"]["rouDerecognised"])
    assert gone == D(s["rouDerecognised"]) and abs(gone - D(before["2025-12"]["rouClosing"]) / 2) <= D("0.01")  # half of the asset
    assert D(s["gain"]) == D("6500") - gone == -net(b["journals"], "sublease_gain_loss")
    for c in ("liabClosing", "interest", "payments"):  # what is owed to the landlord doesn't move
        assert [r[c] for r in b["rows"]] == [r[c] for r in plain["rows"]]
    assert net(b["journals"], "sublease_receivable") == 0 and net(b["journals"], "sublease_cash") == 18 * 400
    assert -net(b["journals"], "sublease_finance_income") == 18 * 400 - 6500
    assert rows["2027-12"]["rouClosing"] == "0.00" and net(b["journals"], "rou_cost") + net(b["journals"], "rou_accdep") == 0


def test_a_finance_sublease_that_ends_early_gives_the_asset_back(world):
    world.decision, world.facts = "finance", {"economicLifeYears": "1.8"}
    world.approve(event="sublease", effectiveDate="2026-01-01", sublease={**SUB, "fairValue": "6500"})
    left = {r["month"]: r for r in world.books()["rows"]}["2026-12"]["subleaseNetInvestment"]
    o = world.approve(event="sublease_end", effectiveDate="2027-01-01", subleaseEnd={"index": 0, "fee": "300"})
    assert abs(D(o["sublease"]["netInvestment"]) - D(left)) <= D("0.01") and o["sublease"]["gain"] == "300.00"
    b = world.books()
    balanced(b["journals"])
    rows = {r["month"]: r for r in b["rows"]}
    assert rows["2027-01"]["subleaseReturned"] == o["sublease"]["netInvestment"] and D(rows["2027-01"]["depreciation"]) > D(rows["2026-12"]["depreciation"])
    assert net(b["journals"], "sublease_receivable") == 0 and net(b["journals"], "sublease_cash") == 12 * 400 + 300
    assert rows["2027-12"]["rouClosing"] == "0.00" and net(b["journals"], "rou_cost") + net(b["journals"], "rou_accdep") == 0
    assert world.preview(event="sublease", effectiveDate="2027-02-01", sublease={**SUB, "share": "1", "fairValue": "4000", "endDate": "2027-12-31"})["sublease"]["classification"] == "finance"


def test_what_comes_back_at_the_end_is_in_the_rate_and_the_books(world):
    """20.17(b): an unguaranteed residual value. The rate makes the rent and what comes back worth the fair value, the
    receivable runs down to that value, and it becomes the asset again the day after the sublease ends."""
    world.decision, world.facts = "finance", {"economicLifeYears": 10}
    ask = {"event": "sublease", "effectiveDate": "2026-01-01", "sublease": {**SUB, "fairValue": "9000"}}
    o = world.preview(**ask)
    assert o["sublease"]["classification"] == "operating" and "7,200 today even before discounting" in o["sublease"]["basis"]
    mine = {**SUB, "fairValue": "9000", "classification": "finance", "classificationReason": "They carry the risk"}
    assert "residual value" in world.preview(**{**ask, "sublease": mine})["errors"]["fairValue"]  # 7,200 of rent can't be worth 9,000
    o = world.preview(**{**ask, "sublease": {**mine, "residualValue": "3000"}})
    assert (o["sublease"]["classification"], o["sublease"]["suggested"], o["sublease"]["netInvestment"]) == ("finance", "operating", "9000.00")
    assert "at the rate implicit in the sublease" in o["sublease"]["basis"]
    assert "nothing comes back" in world.preview(**{**ask, "sublease": {**mine, "residualValue": "3000", "endDate": "2027-12-31"}})["errors"]["residualValue"]
    assert world.preview(**{**ask, "sublease": {**mine, "residualValue": "-1"}})["errors"]["residualValue"]
    plain = world.books()
    o = world.approve(**{**ask, "sublease": {**mine, "residualValue": "2000"}})
    assert o["sublease"]["residualValue"] == "2000"
    b = world.books()
    balanced(b["journals"])
    rows, before = {r["month"]: r for r in b["rows"]}, {r["month"]: r for r in plain["rows"]}
    assert rows["2027-06"]["subleaseNetInvestment"] == "2000.00" and rows["2027-07"]["subleaseReturned"] == "2000.00"
    assert D(rows["2027-07"]["rouClosing"]) - D(rows["2027-06"]["rouClosing"]) == 2000 - D(rows["2027-07"]["depreciation"])
    assert D(rows["2027-08"]["depreciation"]) > D(before["2027-08"]["depreciation"]) / 2  # the half that came back is depreciated again
    assert [r["liabClosing"] for r in b["rows"]] == [r["liabClosing"] for r in plain["rows"]]
    assert net(b["journals"], "sublease_receivable") == 0 and net(b["journals"], "sublease_cash") == 7200
    assert -net(b["journals"], "sublease_finance_income") == 7200 + 2000 - 9000
    assert rows["2027-12"]["rouClosing"] == "0.00" and net(b["journals"], "rou_cost") + net(b["journals"], "rou_accdep") == 0
    # the space it gives back can be sublet again in full once it is back
    assert not world.preview(event="sublease", effectiveDate="2027-07-01", sublease={**SUB, "share": "1", "endDate": "2027-12-31"})["errors"]
    subs = sme.let_out(world.vs[-1].terms, finance=True)["subleases"]
    lz = {"code": "L1", "name": "Shop", "assetClass": "property", "currency": "USD", "exempt": None, "rows": b["rows"], "expense": {}, "paid": {}, "rate": D("0.10"),
          "options": [], "indexLinked": False, "subleases": subs, "impairments": [], "commencement": "2025-01-01",
          "subFuture": sublease_future(b["rows"], subs, "2025-01-01", "periodic", "2026-12"), "subFinPv": finance_sublease_pv(subs, "2025-01-01", "periodic", "2026-12")}
    note = {n["id"]: n for n in build_smes([lz], "2026-12", 1, "USD", list(SME_ITEMS))["notes"]}["finance_subleases"]
    t = {r["label"]: r["values"][0] for r in note["tables"][1]["rows"]}
    assert note["tables"][0]["rows"][-1]["values"][0] == "4400.00" and t["Unguaranteed residual values (undiscounted)"] == "2000.00"
    assert D(t["Of which: present value of minimum lease payments"]) + D(t["Of which: present value of unguaranteed residual values"]) == D(t["Net investment (receivable)"])
    assert t["Net investment (receivable)"] == rows["2026-12"]["subleaseNetInvestment"] and "2,000.00 when it comes back" in note["text"][0]


def test_the_notes_show_a_finance_sublease(world):
    world.decision, world.facts = "finance", {"economicLifeYears": "1.8"}
    world.approve(event="sublease", effectiveDate="2026-01-01", sublease={**SUB, "fairValue": "6500"})
    world.approve(event="sublease", effectiveDate="2026-03-01", sublease={**SUB, "sublessee": "Stall", "share": "0.25", "endDate": "2026-08-31"})
    b = world.books()
    subs = sme.let_out(world.vs[-1].terms, finance=True)["subleases"]
    lz = {"code": "L1", "name": "Shop", "assetClass": "property", "currency": "USD", "exempt": None, "rows": b["rows"], "expense": {}, "paid": {}, "rate": D("0.10"),
          "options": [], "indexLinked": False, "subleases": subs, "impairments": [], "commencement": "2025-01-01",
          "subFuture": sublease_future(b["rows"], subs, "2025-01-01", "periodic", "2026-12"), "subFinPv": finance_sublease_pv(subs, "2025-01-01", "periodic", "2026-12")}
    pack = build_smes([lz], "2026-12", 1, "USD", list(SME_ITEMS))
    note = {n["id"]: n for n in pack["notes"]}
    fin = {r["label"]: r["values"] for r in note["finance_subleases"]["tables"][0]["rows"]}
    ni = {r["label"]: r["values"][0] for r in note["finance_subleases"]["tables"][1]["rows"]}
    closing = {r["month"]: r for r in b["rows"]}["2026-12"]["subleaseNetInvestment"]
    assert fin["Not later than one year"][0] == "2400.00" and fin["Total"] == ["2400.00", closing] == ["2400.00", ni["Net investment (receivable)"]]
    assert ni["Unguaranteed residual values (undiscounted)"] == "0.00" and "No unguaranteed residual value" in note["finance_subleases"]["text"][-1]
    assert D(ni["Less: unearned finance income"]) == D(closing) - 2400 and "15.86%" in note["finance_subleases"]["text"][0]
    assert "Stall" in note["subleases"]["text"][0] and "Cafe" not in str(note["subleases"]["text"])
    pl = {r["label"]: r["values"][0] for r in note["pl"]["tables"][0]["rows"]}
    assert D(pl["Finance income on space sublet under finance leases"]) < 0 and "Gain (-) or loss on space sublet under finance leases" in pl
    assert "derecognised" in note["policy"]["text"][-1] and "straight-line" in note["policy"]["text"][-1]


def test_a_finance_lease_is_still_remeasured_when_it_is_modified(world):
    world.decision, world.facts = "finance", {"economicLifeYears": 4}
    o = world.approve(event="modification", effectiveDate="2026-07-01", newAmount="1600")
    assert D(o["segment"]["L0"]) > D(o["segment"]["liabBefore"]) > 0 and o["journals"]
    assert world.preview(event="index", effectiveDate="2027-01-01", newAmount="1700")["journals"] == []


def test_the_notes_show_what_is_sublet(world):
    world.approve(event="sublease", effectiveDate="2026-01-01", sublease=SUB)
    subs = world.vs[-1].terms["subleases"]
    from komputy_workers.leases.domain import sublease
    rows = sublease.exempt_books(world.vs[-1].terms)[0]
    lz = {"code": "L1", "name": "Shop", "assetClass": "property", "currency": "USD", "exempt": "operating", "rows": [], "expense": months(world.books()["journals"]), "paid": {}, "rate": None,
          "options": [], "indexLinked": False, "subleases": subs, "subIncome": {r["month"]: D(r["subleaseIncome"]) for r in rows},
          "subFuture": sublease_future(rows, subs, "2025-01-01", "periodic", "2026-12")}
    pack = build_smes([lz], "2026-12", 1, "USD", list(SME_ITEMS))
    note = next(n for n in pack["notes"] if n["id"] == "subleases")
    assert [r["values"][0] for r in note["tables"][0]["rows"]] == ["2400.00", "0.00", "0.00", "2400.00"] and "50% of the space is sublet to Cafe" in note["text"][0]
    pl = next(n for n in pack["notes"] if n["id"] == "pl")["tables"][0]["rows"]
    assert next(r for r in pl if r["label"].startswith("Income"))["values"] == ["-4813.19", "0.00"]  # 7,200 over 546 days, 365 of them in 2026
    assert next(c for c in pack["checklist"] if c["item"] == "sme_subleases")["status"] == "included"
    empty = build_smes([{**lz, "subleases": [], "subFuture": [], "subIncome": {}}], "2026-12", 1, "USD", list(SME_ITEMS))
    assert not any(n["id"] == "subleases" for n in empty["notes"]) and next(c for c in empty["checklist"] if c["item"] == "sme_subleases")["note"] == "Nothing is sublet"
