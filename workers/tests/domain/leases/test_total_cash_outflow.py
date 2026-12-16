"""IFRS 16.53(g): every lease payment is in the total cash outflow once, also what never was in the liability's payments:
rent paid on or before the start date (24(b)) and a fee for ending a lease early."""

from decimal import Decimal

import pytest

from komputy_workers.leases import fx
from komputy_workers.leases.disclosures import build
from komputy_workers.leases.domain.engine import compute, contract_flows, paid_at_start

D = Decimal


def terms(frequency="quarterly", timing="advance", start="2026-01-01", end="2028-12-31", **kw):
    return {"commencementDate": start, "endDate": end, "paymentRule": {"amount": "3000", "frequency": frequency, "timing": timing}, **kw}


def initial(t, **kw):
    return {"start": t["commencementDate"], "terms": t, "rate": "0.08", "event": "initial", **kw}


def lease(inputs, **kw):
    c = compute(inputs)
    assert c.ok
    return c, {"code": "L1", "name": "L1", "assetClass": "property", "currency": "USD", "exempt": None, "rows": c.rows, "expense": {}, "upfront": paid_at_start(inputs),
               "rate": D("0.08"), "commencement": inputs[0]["terms"]["commencementDate"], "options": [], "indexLinked": False, **kw}


def cash(lz, key, x18=None):
    pack = build([lz], key, 1, "USD", {}, ["total_cash_outflow"], x18=x18)
    note = next(n for n in pack["notes"] if n["id"] == "cash")
    rows = {r["label"]: [D(v) for v in r["values"]] for r in note["tables"][0]["rows"]}
    for col in (0, 1):
        assert sum(v[col] for k, v in rows.items() if not k.startswith("Total")) == rows["Total cash outflow for leases"][col]
    return rows, note, pack


def credited(c, year):
    return sum((D(j["credit"]) - D(j["debit"]) for j in c.journals if j["account"] == "cash_payable" and j["month"][:4] == year), D(0))


@pytest.mark.parametrize("frequency", ["monthly", "quarterly", "annual"])
@pytest.mark.parametrize("timing", ["advance", "arrears"])
@pytest.mark.parametrize("start", ["2026-01-01", "2026-02-17"])
def test_the_total_is_what_was_paid_in_every_year(frequency, timing, start):
    c, lz = lease([initial(terms(frequency, timing, start))])
    for year in ("2026", "2027", "2028"):
        rows, _, _ = cash(lz, f"{year}-12")
        # the books post every payment to cash, so the note has to agree with them
        assert rows["Total cash outflow for leases"][0] == credited(c, year) == sum((f.amount for f in c.flows if f.date[:4] == year), D(0))


def test_rent_on_the_first_day_has_its_own_line():
    _, lz = lease([initial(terms())])
    rows, note, pack = cash(lz, "2026-12")
    assert rows["Lease payments made on or before the start date"] == [D(3000), D(0)]
    assert rows["Total cash outflow for leases"] == [D(12000), D(0)]
    assert any("investing activities" in t for t in note["text"]) and any("auditor" in w for w in pack["warnings"]) and not any("auditor" in t for t in note["text"])
    later, note, pack = cash(lz, "2028-12")
    assert "Lease payments made on or before the start date" not in later and not any("auditor" in w for w in pack["warnings"])
    assert cash(lz, "2027-12")[0]["Lease payments made on or before the start date"] == [D(0), D(3000)]  # the comparative


def test_rent_paid_before_the_start_counts_in_the_starting_month():
    c, lz = lease([initial(terms(timing="arrears", prepaidBeforeCommencement="500", initialDirectCosts="70", incentivesReceived="40"))])
    assert lz["upfront"] == {"2026-01": D(500)}  # costs paid to others and incentives are not payments to the lessor
    assert cash(lz, "2026-12")[0]["Total cash outflow for leases"][0] == 12500 == credited(c, "2026")


def test_a_fee_for_leaving_early_is_in_the_total():
    t = terms()
    c, lz = lease([initial(t), {"start": "2027-06-01", "terms": t, "rate": "0.08", "event": "termination", "terminationPenalty": "2500"}])
    rows, note, _ = cash(lz, "2027-12")
    assert rows["Fees paid to end leases early"] == [D(2500), D(0)]
    assert rows["Total cash outflow for leases"][0] == 6000 + 2500 == credited(c, "2027")
    assert any("settle the lease liability" in x for x in note["text"])


def test_an_expensed_lease_put_on_the_balance_sheet_counts_each_payment_once():
    old, new = terms(end="2026-12-31"), terms()
    inputs = [{**initial(old), "rate": "0"}, {"start": "2026-10-01", "terms": new, "rate": "0.08", "event": "term", "capitalised": True}]
    paid: dict[str, D] = {}
    for f in contract_flows(inputs[:1]):
        if f.date < "2026-10-01":
            paid[f.date[:7]] = paid.get(f.date[:7], D(0)) + f.amount
    _, lz = lease(inputs, was="short_term", moved="2026-10-01", paid=paid)
    assert lz["upfront"] == {"2026-10": D(3000)}
    rows, _, _ = cash(lz, "2026-12")
    assert rows["Short-term and low-value lease payments"][0] == 9000 and rows["Total cash outflow for leases"][0] == 12000


def test_a_transfer_that_is_not_a_sale_has_no_lease_payments():
    t = terms(saleLeaseback={"isSale": False, "carryingAmount": "20000", "fairValue": "30000", "proceeds": "30000"})
    assert paid_at_start([initial(t)]) == {}


def test_ifrs_18_names_the_activity():
    from komputy_workers.leases.ifrs18 import status

    _, lz = lease([initial(terms(start="2027-01-01", end="2029-12-31"))])
    rows, _, _ = cash(lz, "2027-12", status("2027-01", 1, None, None, {"cashFlows": {"upfront": "financing"}}))
    assert rows["Lease payments made on or before the start date (financing activities)"][0] == 3000


def test_the_notes_agree_with_the_translated_books():
    c, lz = lease([initial(terms())])
    rates = {r["month"]: (D(1300) + 5 * i, D(1297) + 5 * i) for i, r in enumerate(c.rows)}
    js = fx.translate(c.journals, rates, "2026-12", "USD")
    lz |= {"rows": fx.rows_from(js, c.rows, "2026-12", rates["2026-12"][0]), "upfront": fx.expense_by_month(lz["upfront"], rates, "2026-12")}
    booked = sum((D(j["credit"]) - D(j["debit"]) for j in js if j["account"] == "cash_payable" and j["month"] <= "2026-12"), D(0))
    assert cash(lz, "2026-12")[0]["Total cash outflow for leases"][0] == booked
