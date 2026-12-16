"""IFRS for SMEs: changes to a lease and space sublet to others. A change counts from its date (20.8, Module 20), and a
sublease is an operating lease whose rent is income (20.25)."""

import asyncio
from datetime import date
from decimal import Decimal
from types import SimpleNamespace

import pytest

from komputy_workers.leases import common, events, rules, sme
from komputy_workers.leases.common import version_ns
from komputy_workers.leases.disclosures import SME_ITEMS, build_smes, sublease_future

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
                               assessment=d["assessment"], rate=d["rate"], termination_penalty=D(d["terminationPenalty"]) if d["terminationPenalty"] else None))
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


def test_a_sublease_that_would_be_a_finance_lease_is_refused(world):
    world.decision = "finance"
    ask = {"event": "sublease", "effectiveDate": "2026-01-01", "sublease": SUB}
    assert "economic life first" in world.preview(**ask)["errors"]["sublease"]
    world.facts = {"economicLifeYears": "1.8"}
    assert "20.5(c)" in world.preview(**ask)["errors"]["sublease"]
    world.facts = {"economicLifeYears": 10, "fairValue": "14000"}  # half of it is 7,000 and the rent is worth about 6,700
    assert "20.5(d)" in world.preview(**ask)["errors"]["sublease"]
    world.facts = {"economicLifeYears": 10, "fairValue": "90000"}
    assert not world.preview(**ask)["errors"]
    assert world.preview(**{**ask, "sublease": {**SUB, "classification": "finance", "classificationReason": "mine"}})["errors"]["classification"]
    assert world.preview(**{**ask, "sublease": {**SUB, "endDate": "2030-01-01"}})["errors"]["subleaseEnd"]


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
