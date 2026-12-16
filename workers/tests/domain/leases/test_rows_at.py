"""The notes of a period show the payments still to come as agreed by its end. December's notes are usually drawn up in
January or later, when January's rent rise is already approved: it changes neither what was owed nor what it consisted of."""

import asyncio
import copy
from datetime import date
from decimal import Decimal
from types import SimpleNamespace

import pytest

from komputy_workers.leases import common, sme
from komputy_workers.leases.common import segment_inputs, version_ns
from komputy_workers.leases.disclosures import bal_at, current_portion, rows_at
from komputy_workers.leases.domain.engine import compute

from .test_sme_changes import TERMS, world  # noqa: F401

D = Decimal
LEASE = SimpleNamespace(tenant_id="t", id="l")


@pytest.fixture(autouse=True)
def periodic(monkeypatch):
    async def dc(*a):
        return "periodic"

    monkeypatch.setattr(common, "day_count", dc)


def versions(exemption="none", on="2027-01-01", event="modification", **assessment):
    raised = copy.deepcopy(TERMS)
    raised["paymentRule"]["amountSteps"] = [{"from": on, "amount": "2000"}]
    a = version_ns(n=1, event="initial", status="approved", terms=TERMS, assessment={"exemption": exemption}, rate={"value": "0.10"})
    return [a, version_ns(n=2, event=event, status="approved", effective_date=date.fromisoformat(on), terms=raised, assessment={"exemption": "none", **assessment}, rate={"value": "0.10"})]


def at(vs, key, smes=False, rows=None):
    b = SimpleNamespace(rows=rows if rows is not None else compute(segment_inputs(vs), "periodic").rows)
    return asyncio.run(rows_at(None, LEASE, b, vs, key, smes))


def test_a_change_after_the_period_end_is_left_out():
    vs = versions()
    plain = compute(segment_inputs(vs[:1]), "periodic").rows
    got = at(vs, "2026-12")
    assert got == plain
    owed = bal_at(got, "2026-12", "liabClosing")
    assert sum(D(r["payments"]) for r in got if r["month"] > "2026-12") == 12000 and current_portion(got, "2026-12") == owed


def test_a_change_by_the_period_end_is_in():
    vs = versions(on="2026-12-31")
    rows = compute(segment_inputs(vs), "periodic").rows
    assert at(vs, "2026-12") == rows and at(vs, "2027-03") == rows


def test_a_lease_expensed_until_later_has_nothing_to_come_on_the_balance_sheet():
    vs = versions("short_term", exemptionEnded={"was": "short_term", "on": "2027-01-01", "why": "Longer"})
    got = at(vs, "2026-12")
    assert got and got[-1]["month"] == "2026-12" and all(r["liabClosing"] == "0.00" for r in got)


def test_under_ifrs_for_smes(world):  # noqa: F811
    world.decision = "finance"
    plain = world.books()["rows"]
    world.approve(event="modification", effectiveDate="2027-01-01", newEndDate="2027-06-30", newAmount="800")
    assert at(world.vs, "2026-12", True, world.books()["rows"]) == plain
    world.facts = {"changeFrom": 2}  # an operating lease since then
    books = asyncio.run(sme.sme_books(None, world.vs, SimpleNamespace(decision="finance", facts=world.facts), "periodic"))["rows"]
    assert at(world.vs, "2026-12", True, books) == plain and at(world.vs, "2027-01", True, books) == books
