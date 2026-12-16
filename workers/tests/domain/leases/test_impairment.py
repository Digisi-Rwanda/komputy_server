"""The leased asset is worth less than its carrying amount (IFRS 16.33 with IAS 36; IFRS for SMEs 20.12, Section 27)."""

import asyncio
import copy
from datetime import date
from decimal import Decimal
from types import SimpleNamespace

import pytest

from komputy_workers.leases import common, events, fx, sme
from komputy_workers.leases.common import segment_inputs, version_ns
from komputy_workers.leases.disclosures import ITEMS, SME_ITEMS, build, build_smes
from komputy_workers.leases.domain import impairment
from komputy_workers.leases.domain.engine import compute, group_schedule

from .test_fx import _months
from .test_sme_changes import balanced, months, net

D = Decimal
# 60 months of 1,000 at the end of each: at 0% the asset starts at 60,000 and loses 1,000 a month
TERMS = {"commencementDate": "2026-01-01", "endDate": "2030-12-31", "paymentRule": {"amount": "1000", "frequency": "monthly", "timing": "arrears", "escalation": {"type": "none"}}}


@pytest.fixture
def world(monkeypatch):
    """The form's preview without a database."""
    w = SimpleNamespace(framework="IFRS16", treatment="capitalised", decision=None, rates={}, functional="USD", rate="0.10", vs=[])

    async def entity(*a, **k):
        return SimpleNamespace(currency=w.functional)

    async def framework(*a):
        return w.framework

    async def treatment(*a):
        return w.treatment

    async def decision(*a):
        return w.decision

    async def periodic(*a):
        return "periodic"

    async def setup(conn, tenant, kind=None):
        return [SimpleNamespace(status="approved", effective_from=date(2000, 1, 1), version=1, data={
            "rates": [{"currency": "USD", "month": m, "closing": str(c), "average": str(a)} for m, (c, a) in w.rates.items()]})] if kind == "fx" else []

    async def curve(*a):
        return {"value": w.rate, "source": "curve"}

    for target, fn in ((common, {"entity_of": entity}), (sme, {"framework_of": framework, "treatment_of": treatment, "decision_of": decision}),
                       (events, {"day_count": periodic, "entity_of": entity, "setup_versions": setup, "revised_rate": curve})):
        for name, f in fn.items():
            monkeypatch.setattr(target, name, f)
    lease = SimpleNamespace(currency="USD", tenant_id="t", id="l", name="Shop", counterparty_id="c", asset_class="property")

    def start(exemption="none", rate="0.10", terms=TERMS):
        w.rate = rate
        w.vs = [version_ns(n=1, event="initial", status="approved", terms=copy.deepcopy(terms), assessment={"exemption": exemption}, rate={"value": rate})]
        return w

    def add(d):
        w.vs.append(version_ns(n=d["n"], event=d["event"], status="approved", effective_date=date.fromisoformat(d["effectiveDate"]), reason=d["reason"], terms=d["terms"], assessment=d["assessment"],
                               rate=d["rate"], scope_decrease=D(d["scopeDecrease"]) if d["scopeDecrease"] else None, termination_penalty=D(d["terminationPenalty"]) if d["terminationPenalty"] else None))

    def test(on, amount, basis="worth", **x):
        p = SimpleNamespace(tenantId="t", event={"event": "impairment", "effectiveDate": on, "reason": "The shop closed", "impairment": {"basis": basis, "amount": str(amount), **x}})
        return asyncio.run(events.impairment_preview(None, p, lease, w.vs))

    def impair(on, amount, basis="worth", **x):
        o = test(on, amount, basis, **x)
        assert not o["errors"], o["errors"]
        assert o["ok"]
        add(o["draft"])
        return o

    def change(**ev):
        v, errs = events.event_version(w.vs, {"reason": "Addendum", "rate": {"value": w.rate}, **ev})
        assert not errs, errs
        errs = asyncio.run(common.validate_version(None, lease, v, w.vs))
        assert not errs, errs
        add(events.draft_of(v))

    w.start, w.test, w.impair, w.change = start, test, impair, change
    w.compute = lambda: compute(segment_inputs(w.vs))
    return start()


def at(rows, m, col="rouClosing"):
    return D(next(r for r in rows if r["month"] == m)[col])


def test_the_asset_falls_to_what_it_is_worth_and_what_is_owed_stays(world):
    plain = world.compute()
    book = at(plain.rows, "2027-12")
    o = world.impair("2027-12-31", "20000", method="use")
    rec = o["impairment"]
    assert D(rec["before"]) == book and rec["after"] == "20000.00" and D(rec["loss"]) == book - 20000
    assert o["segment"]["rouBefore"] == rec["before"] and o["segment"]["R0"] == "20000.00"
    assert [(j["account"], j["debit"], j["credit"]) for j in o["journals"]] == [("impairment_loss", rec["loss"], "0.00"), ("rou_accdep", "0.00", rec["loss"])]
    c = world.compute()
    assert c.ok, [x for x in c.checks if not x["ok"]]
    balanced(c.journals)
    for a, b in zip(plain.rows, c.rows, strict=True):  # the liability, interest and payments don't move at all
        assert all(a[k] == b[k] for k in ("liabOpening", "interest", "payments", "liabClosing", "remeasurement", "derecognised", "gainLoss", "rouAdjustment"))
        assert a["month"] > "2027-12" or a["depreciation"] == b["depreciation"]
    assert at(c.rows, "2027-12") == 20000 and at(c.rows, "2027-12", "impairment") == D(rec["loss"])
    after = [D(r["depreciation"]) for r in c.rows if r["month"] > "2027-12"]
    assert len(after) == 36 and all(abs(x - D(20000) / 36) < D("0.02") for x in after) and sum(after) == 20000  # IAS 36.63
    assert D(c.rows[-1]["rouClosing"]) == 0
    # over the lease the same is charged: what was written off is depreciation that doesn't come later
    assert net(c.journals, "impairment_loss") + net(c.journals, "depreciation_expense") == net(plain.journals, "depreciation_expense")


def test_a_test_in_the_middle_of_a_month_counts_from_the_close_of_that_day(world):
    book = impairment.carrying(segment_inputs(world.vs), "2027-12-15", "periodic")
    assert at(world.compute().rows, "2027-12") < book < at(world.compute().rows, "2027-11")
    o = world.impair("2027-12-15", "20000")
    assert abs(D(o["impairment"]["before"]) - book) <= D("0.005")
    c = world.compute()
    assert c.ok and at(c.rows, "2027-12") < 20000  # the rest of December is depreciated on the new amount
    assert at(c.rows, "2027-12", "impairment") == D(o["impairment"]["loss"])


def test_its_part_of_a_loss_on_a_group(world):
    book = at(world.compute().rows, "2027-12")
    o = world.impair("2027-12-31", "5,000", "loss")
    assert o["impairment"]["loss"] == "5000.00" and D(o["impairment"]["after"]) == book - 5000


def test_written_off_entirely(world):
    world.impair("2027-12-31", "0")
    c = world.compute()
    assert c.ok and at(c.rows, "2027-12") == 0 and all(D(r["depreciation"]) == 0 for r in c.rows if r["month"] > "2027-12")
    assert at(c.rows, "2027-12", "liabClosing") > 0


def test_taken_back_up_to_what_it_would_have_been(world):
    without = at(world.compute().rows, "2028-12")
    world.impair("2027-12-31", "12000")
    now = at(world.compute().rows, "2028-12")
    assert abs(now - 8000) < D("0.02")
    some = world.test("2028-12-31", "10000")["impairment"]  # part of it
    assert some["after"] == "10000.00" and D(some["loss"]) == now - 10000 and not some["limited"]
    o = world.impair("2028-12-31", "999999")
    rec = o["impairment"]
    assert rec["limited"] and D(rec["after"]) == without and D(rec["loss"]) == now - without  # IAS 36.117
    assert next((j["account"], j["debit"]) for j in o["journals"]) == ("rou_accdep", str(without - now))
    c = world.compute()
    assert c.ok and at(c.rows, "2028-12") == without and D(c.rows[-1]["rouClosing"]) == 0
    balanced(c.journals)
    assert "nothing left to take back" in world.test("2029-12-31", "999999")["errors"]["impairment"]


def test_what_is_refused(world):
    book = at(world.compute().rows, "2027-12")
    e = world.test("2027-12-31", book + 1)["errors"]["impairment"]
    assert "isn't impaired" in e and f"{book:,.2f}" in e
    assert "nothing to record" in world.test("2027-12-31", book)["errors"]["impairment"]
    assert "can't be more" in world.test("2027-12-31", "90000", "loss")["errors"]["impairment"]
    for bad in ("", "abc", "-5"):
        assert "number" in world.test("2027-12-31", bad)["errors"]["impairment"]
    assert "number" in world.test("2027-12-31", "0", "loss")["errors"]["impairment"]
    assert world.test("2031-12-31", "1")["errors"]["effectiveDate"] and world.test("2025-12-31", "1")["errors"]["effectiveDate"]
    world.impair("2027-12-31", "20000")
    assert world.test("2027-12-31", "10000")["errors"]["effectiveDate"]  # one test a day
    world.start("short_term")
    assert "16.6" in world.test("2027-12-31", "1")["errors"]["event"]


@pytest.mark.parametrize("change", [
    {"event": "modification", "newAmount": "1200"}, {"event": "index", "newAmount": "1050"}, {"event": "term", "newEndDate": "2032-12-31"},
    {"event": "modification", "newAmount": "600", "scopeDecrease": "0.4"}, {"event": "termination", "terminationPenalty": "500"},
], ids=["rent", "index", "term", "space", "end"])
@pytest.mark.parametrize("on", ["2028-01-01", "2028-06-15"])
def test_later_changes_start_from_the_written_down_asset(world, change, on):
    world.impair("2027-12-31", "20000")
    world.change(effectiveDate=on, **change)
    c = world.compute()
    assert c.ok, [x for x in c.checks if not x["ok"]]
    balanced(c.journals)
    seg = c.segments[-1]
    assert abs(seg.rou_before - (20000 if on == "2028-01-01" else D(20000) * (1 - D("5.4667") / 36))) < 1
    assert D(c.rows[-1]["rouClosing"]) == 0 and D(c.rows[-1]["liabClosing"]) == 0


def test_on_the_day_of_another_change(world):
    world.change(event="modification", effectiveDate="2027-12-31", newAmount="1200")
    book = at(world.compute().rows, "2027-12")
    o = world.impair("2027-12-31", "20000")
    assert D(o["impairment"]["before"]) == book
    c = world.compute()
    assert c.ok and at(c.rows, "2027-12") == 20000


def test_space_that_is_sublet_is_not_in_the_test(world):
    sub = {"sublessee": "Cafe", "endDate": "2030-12-31", "amount": "700", "frequency": "monthly", "timing": "arrears", "share": "0.5"}
    book = at(world.compute().rows, "2027-12")
    world.change(event="sublease", effectiveDate="2027-12-10", sublease=sub)
    half = at(world.compute().rows, "2027-12")
    assert abs(half - book / 2) < 1
    world.impair("2027-12-31", "10000")
    c = world.compute()
    assert c.ok and at(c.rows, "2027-12") == 10000
    balanced(c.journals)
    assert net(c.journals, "sublease_gain_loss") == net(compute(segment_inputs(world.vs[:2])).journals, "sublease_gain_loss")


def test_the_year_adds_up(world):
    world.impair("2027-12-31", "20000")
    rows = world.compute().rows
    y = {r["month"]: r for r in group_schedule([dict(r) for r in rows], "year")}
    assert D(y["FY2027"]["impairment"]) == at(rows, "2027-12", "impairment") and D(y["FY2028"]["impairment"]) == 0


def test_a_schedule_without_one_has_no_column(world):
    assert "impairment" not in world.compute().rows[0] and "impairment" not in group_schedule([dict(r) for r in world.compute().rows], "year")[0]


def rates(step):
    return {m: (D(1300 + step * i), D(1300 + step * i)) for i, m in enumerate(_months(72))}


@pytest.mark.parametrize("worth", ["15000000", "0"])
def test_a_lease_in_another_currency_is_tested_in_yours(world, worth):
    world.functional, world.rates = "RWF", rates(10)
    book = at(world.compute().rows, "2027-12")  # in USD; in the books at January 2026's rate, 1,300
    o = world.impair("2027-12-31", worth)
    rec = o["impairment"]
    assert rec["currency"] == "RWF" and abs(D(rec["before"]) - book * 1300) < 8 and D(rec["after"]) == D(worth)
    assert D(rec["functionalLoss"]) == D(rec["before"]) - D(rec["after"])
    c = world.compute()
    assert c.ok and abs(at(c.rows, "2027-12") - D(worth) / 1300) < D("0.01")
    js = fx.translate(c.journals, world.rates, "2028-12", "USD")
    for m in {j["month"] for j in js}:
        assert sum((D(j["debit"]) - D(j["credit"]) for j in js if j["month"] == m), D(0)) == 0
    left = sum((D(j["debit"]) - D(j["credit"]) for j in js if j["account"] in ("rou_cost", "rou_accdep") and j["month"] <= "2027-12"), D(0))
    assert abs(left - D(worth)) <= D("8") and (D(worth) or left == 0)
    assert abs(net(js, "impairment_loss") - D(rec["functionalLoss"])) <= 8
    assert not months([j for j in js if j["kind"] == "fx" and j["account"].startswith("rou")], "rou_cost")  # the asset is never retranslated
    rows = fx.rows_from(js, c.rows, "2028-12", world.rates["2028-12"][0])
    r = next(x for x in rows if x["month"] == "2027-12")
    assert D(r["impairment"]) == net(js, "impairment_loss") and D(r["rouClosing"]) == left
    assert D(r["rouOpening"]) - D(r["depreciation"]) - D(r["impairment"]) == D(r["rouClosing"])


def test_the_months_rate_can_still_be_missing(world):
    world.functional, world.rates = "RWF", {m: v for m, v in rates(0).items() if m < "2027-12"}
    assert D(world.test("2027-12-31", "15000000")["impairment"]["after"]) == 15000000  # November's books have the same historical rate
    world.rates = {m: v for m, v in world.rates.items() if m < "2027-10"}
    assert "2027-10" in world.test("2027-12-31", "15000000")["errors"]["impairment"] or "2027-11" in world.test("2027-12-31", "15000000")["errors"]["impairment"]


def test_taken_back_in_another_currency(world):
    world.functional, world.rates = "RWF", rates(10)
    world.impair("2027-12-31", "0")
    o = world.impair("2028-12-31", "999999999")
    rec = o["impairment"]
    assert rec["limited"] and rec["before"] == "0.00" and rec["after"] == rec["cap"] and D(rec["cap"]) > 0
    c = world.compute()
    js = fx.translate(c.journals, world.rates, "2028-12", "USD")
    left = sum((D(j["debit"]) - D(j["credit"]) for j in js if j["account"] in ("rou_cost", "rou_accdep")), D(0))
    assert c.ok and left == D(rec["after"])


def lease_dict(w, c, reason="The shop closed"):
    last = w.vs[-1]
    return {"code": "L1", "name": "Shop", "assetClass": "property", "currency": "USD", "exempt": None, "rows": [dict(r) for r in c.rows], "expense": {}, "rate": D("0.10"),
            "commencement": "2026-01-01", "options": [], "indexLinked": False, "impairments": [{**x, "reason": reason} for x in last.terms["impairments"]]}


def test_the_notes(world):
    world.impair("2027-12-31", "20000", method="use")
    c = world.compute()
    loss = at(c.rows, "2027-12", "impairment")
    pack = build([lease_dict(world, c)], "2027-12", 1, "USD", {}, list(ITEMS), "Acme")
    rou = next(n for n in pack["notes"] if n["id"] == "rou")["tables"]
    now = {r["label"]: D(r["values"][-1]) for r in rou[0]["rows"]}
    assert now["Impairment losses"] == -loss and "Impairment losses reversed" not in now
    parts = [v for k, v in now.items() if "Closing" not in k]
    assert sum(parts) == now["Closing carrying amount"] == 20000
    pl = next(n for n in pack["notes"] if n["id"] == "pl")["tables"][0]["rows"]
    assert next(r for r in pl if r["label"] == "Impairment of right-of-use assets")["values"] == [str(loss), "0.00"]
    note = next(n for n in pack["notes"] if n["id"] == "impairment")
    assert "value in use" in note["text"][0] and "The shop closed" in note["text"][0] and "20,000.00" in note["text"][0].replace("20000.00", "20,000.00")
    assert not any(n["id"] == "impairment" for n in build([lease_dict(world, c)], "2026-12", 1, "USD", {}, list(ITEMS), "Acme")["notes"])


def test_ifrs_18_puts_it_in_operating_profit(world):
    from komputy_workers.leases import ifrs18

    world.impair("2027-12-31", "20000")
    c = world.compute()
    x18 = ifrs18.status("2027-01", 1, None, None, {"categories": {"depreciation": "operating"}})  # a rulebook that predates the line
    pack = build([lease_dict(world, c)], "2027-12", 1, "USD", {}, list(ITEMS), "Acme", x18)
    rows = next(n for n in pack["notes"] if n["id"] == "pl")["tables"][0]["rows"]
    op = rows[: next(i for i, r in enumerate(rows) if r["label"] == "Lease amounts in operating profit") + 1]
    assert "Impairment of right-of-use assets" in [r["label"] for r in op]
    assert D(op[-1]["values"][0]) == sum(D(r["values"][0]) for r in op[:-1] if r["values"] and not r["label"].startswith("Depreciation: "))


def test_ifrs_for_smes(world):
    world.framework, world.decision = sme.SMES, SimpleNamespace(decision="finance", facts={"fairValue": "40000"})
    base = compute(sme.own_inputs(world.vs, world.decision))
    assert abs(D(base.rows[0]["additions"]) - 40000) < D("0.05")  # recorded at fair value (20.9)
    before = at(base.rows, "2027-12")
    o = world.impair("2027-12-31", "20000")
    assert D(o["impairment"]["before"]) == before  # tested against the books, not the uncapped present value
    c = compute(sme.own_inputs(world.vs, world.decision))
    assert c.ok and at(c.rows, "2027-12") == 20000
    for a, b in zip(base.rows, c.rows, strict=True):
        assert a["liabClosing"] == b["liabClosing"] and a["interest"] == b["interest"]
    pack = build_smes([lease_dict(world, c)], "2027-12", 1, "USD", list(SME_ITEMS), "Acme")
    pl = next(n for n in pack["notes"] if n["id"] == "pl")["tables"][0]["rows"]
    assert D(next(r for r in pl if r["label"] == "Impairment of assets held under finance leases")["values"][0]) == before - 20000
    assert any(n["id"] == "impairment" for n in pack["notes"])
    world.start()
    world.treatment = "operating"
    assert "20.15" in world.test("2027-12-31", "1")["errors"]["event"]
