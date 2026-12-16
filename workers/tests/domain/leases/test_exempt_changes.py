"""Changes to a lease that is expensed under the short-term or low-value exemption (IFRS 16.6-7)."""
import asyncio
from decimal import Decimal

from komputy_workers.leases import common, sme
from komputy_workers.leases.common import segment_inputs, version_ns
from komputy_workers.leases.domain.engine import contract_flows, exempt_chain_expense, exempt_expense, exempt_impact
from komputy_workers.leases.events import event_version

TERMS = {"commencementDate": "2026-01-01", "endDate": "2026-12-31",
         "paymentRule": {"amount": "1000", "frequency": "monthly", "timing": "arrears", "escalation": {"type": "none"}}}


def first(terms=TERMS, exemption="short_term"):
    return version_ns(n=1, event="initial", status="approved", terms=terms, assessment={"exemption": exemption}, rate=None)


def change(event, eff, vs=None, exemption="short_term", **kw):
    vs = vs or [first(exemption=exemption)]
    v, errs = event_version(vs, {"event": event, "effectiveDate": eff, "reason": "Addendum", **kw}, 75, exemption)
    assert not errs, errs
    return [*vs, v]


def monthly(js):
    out = {}
    for j in js:
        if j["account"] == "lease_expense":
            out[j["month"]] = out.get(j["month"], Decimal(0)) + Decimal(j["debit"]) - Decimal(j["credit"])
    return out


def balanced(js):
    return sum(Decimal(j["debit"]) - Decimal(j["credit"]) for j in js) == 0


def test_a_lease_without_changes_is_booked_as_before():
    assert exempt_chain_expense(segment_inputs([first()])) == exempt_expense(TERMS)


def test_an_extension_leaves_the_past_alone_and_spreads_the_rest():
    vs = change("term", "2026-10-01", newEndDate="2027-06-30")
    js = exempt_chain_expense(segment_inputs(vs))
    m, before = monthly(js), monthly(exempt_expense(TERMS))
    assert balanced(js) and sum(m.values()) == Decimal("18000.00")
    assert all(m[k] == before[k] for k in before if k < "2026-10")
    assert len(m) == 18 and m["2027-06"] > 900


def test_a_new_rent_counts_from_its_date():
    vs = change("modification", "2026-07-01", newAmount="1300")
    m = monthly(exempt_chain_expense(segment_inputs(vs)))
    assert sum(m.values()) == Decimal("13800.00")
    assert m["2026-06"] == monthly(exempt_expense(TERMS))["2026-06"]
    assert exempt_impact(segment_inputs(vs[:1]), segment_inputs(vs)) == {"before": "6049.32", "after": "7849.32", "endDate": "2026-12-31"}


def test_a_lease_that_ends_early_stops_and_takes_the_penalty():
    vs = change("termination", "2026-09-01", terminationPenalty="500")
    js = exempt_chain_expense(segment_inputs(vs))
    m = monthly(js)
    assert balanced(js) and sum(m.values()) == Decimal("8500.00") and max(m) == "2026-09"
    assert sum(f.amount for f in contract_flows(segment_inputs(vs))) == Decimal("8500")


def test_rent_paid_in_advance_for_unused_months_is_expensed_on_leaving():
    terms = {**TERMS, "paymentRule": {**TERMS["paymentRule"], "amount": "12000", "frequency": "annual", "timing": "advance"}}
    m = monthly(exempt_chain_expense(segment_inputs(change("termination", "2026-07-01", vs=[first(terms)]))))
    assert sum(m.values()) == Decimal("12000.00") and m["2026-07"] > 6000


def test_two_changes_in_one_month_still_add_up():
    vs = change("modification", "2026-07-10", newAmount="1300")
    vs[-1].status = "approved"
    vs = change("term", "2026-07-20", vs=vs, newEndDate="2027-03-31")
    js = exempt_chain_expense(segment_inputs(vs))
    assert balanced(js) and sum(monthly(js).values()) == sum(f.amount for f in contract_flows(segment_inputs(vs)))


def errors(vs, eff, monkeypatch):
    async def params(conn, key, on):
        return {"maxTermMonths": 12, "purchaseOptionAllowed": False}

    monkeypatch.setattr("komputy_workers.leases.rules.params", params)
    return asyncio.run(common.exempt_change_errors(None, vs[-1], eff))


def test_the_twelve_months_count_again_from_the_change(monkeypatch):
    assert errors(change("term", "2026-10-01", newEndDate="2027-09-30"), "2026-10-01", monkeypatch) == {}
    e = errors(change("term", "2026-10-01", newEndDate="2027-12-31"), "2026-10-01", monkeypatch)
    assert "16.7" in e["endDate"] and "on the balance sheet from that day" in e["endDate"]
    assert errors(change("index", "2026-10-01", newAmount="1100"), "2026-10-01", monkeypatch) == {}
    # a low-value asset has no limit on its term
    assert errors(change("term", "2026-10-01", exemption="low_value", newEndDate="2029-12-31"), "2026-10-01", monkeypatch) == {}
    assert errors(change("term", "2026-10-01", newEndDate="2026-08-31"), "2026-10-01", monkeypatch)["endDate"]


def test_a_changed_expensed_lease_has_no_rate_or_space_to_remeasure():
    v = change("modification", "2026-07-01", newAmount="900", scopeDecrease="0.25")[-1]
    assert v.scope_decrease is None and v.rate is None


def test_an_smes_operating_lease_stops_when_it_ends_early():
    segs = [{"start": "2026-01-01", "terms": TERMS, "event": "initial"}, {"start": "2026-09-01", "terms": TERMS, "event": "termination", "terminationPenalty": "0"}]
    for as_paid in (False, True):
        m = monthly(sme.operating_journals(segs, as_paid))
        assert sum(m.values()) == Decimal("8000.00") and max(m) <= "2026-09"
