"""IFRS 18 for leases: categories in profit or loss, cash flow activities, first application and the years before it."""

from decimal import Decimal

from komputy_workers.leases import ifrs18
from komputy_workers.leases.disclosures import ITEMS, build
from tests.domain.leases.test_disclosures import _lease, _note, _short, _val


def _pack(key: str, fy: int = 1, chosen: str | None = None, interest_paid: str | None = None, params: dict | None = None) -> dict:
    from komputy_workers.leases.disclosures import fy_first

    leases = [_lease("L1", "property", "2025-01-01", "2030-12-31", "1000000"), _short("S1", "2027-03-01", "2027-10-31", "200000")]
    x18 = ifrs18.status(fy_first(key, fy), fy, chosen, interest_paid, params)
    return build(leases, key, fy, "RWF", {"shortTermClasses": ["property"]}, list(ITEMS), "Acme Ltd", x18)


def _labels(t: dict) -> list[str]:
    return [r["label"] for r in t["rows"]]


def _items(pack: dict) -> set[str]:
    return {c["item"] for c in pack["checklist"]}


def test_adoption_year_follows_the_financial_year() -> None:
    assert ifrs18.adoption_start(1, None) == "2027-01-01"
    assert ifrs18.adoption_start(7, None) == "2027-07-01"  # the first year beginning on or after 1 January 2027 (C1)
    assert ifrs18.status("2026-07", 7, None, None, None)["applies"] is False
    s = ifrs18.status("2027-07", 7, None, None, None)
    assert s["applies"] and s["firstYear"] and not s["early"]
    assert ifrs18.status("2026-01", 1, "2026-01-01", None, None)["early"]


def test_first_year_presents_by_category_and_reconciles_the_comparative() -> None:
    pack = _pack("2027-12")
    assert pack["ifrs18"] == {"from": "2027-01-01", "applies": True, "firstYear": True, "early": False}
    pl = _note(pack, "pl")["tables"][0]
    assert pl["columns"][2].endswith("(restated)")
    labels = _labels(pl)
    op, fin = labels.index("Operating category"), labels.index("Financing category")
    assert op < labels.index("Depreciation of right-of-use assets") < fin < labels.index("Interest on lease liabilities")
    dep, st = _val(pl, "Depreciation of right-of-use assets"), _val(pl, "Short-term lease expense")
    assert st > 0 and _val(pl, "Lease amounts in operating profit") == dep + st
    assert _val(pl, "Lease amounts in the financing category") == _val(pl, "Interest on lease liabilities") > 0
    assert _val(pl, "Lease amounts in operating profit", 1) == _val(pl, "Depreciation of right-of-use assets", 1)  # 2026 restated
    assert "83(a)(i)" in _note(pack, "pl")["text"][0]
    cash = _labels(_note(pack, "cash")["tables"][0])
    assert "Interest portion of lease payments (financing activities)" in cash and "34A" in _note(pack, "cash")["text"][0]
    tr = _note(pack, "ifrs18")
    row = next(r for r in tr["tables"][0]["rows"] if r["label"] == "Interest on lease liabilities")
    assert row["values"][:2] == ["Finance costs", "Financing category"]
    assert Decimal(row["values"][2]) == _val(pl, "Interest on lease liabilities", 1)
    assert {"ifrs18_categories", "ifrs18_cash", "ifrs18_by_nature", "ifrs18_transition"} <= _items(pack)
    assert "financing category" in " ".join(_note(pack, "policy")["text"])


def test_second_year_has_no_transition_note() -> None:
    pack = _pack("2028-12")
    assert pack["ifrs18"]["applies"] and not pack["ifrs18"]["firstYear"]
    assert not any(n["id"] == "ifrs18" for n in pack["notes"]) and "ifrs18_transition" not in _items(pack)


def test_before_adoption_the_new_standard_is_disclosed() -> None:
    pack = _pack("2026-12")
    assert not pack["ifrs18"]["applies"]
    pl = _note(pack, "pl")["tables"][0]
    assert "Operating category" not in _labels(pl)  # IAS 1 presentation still
    policy = " ".join(_note(pack, "policy")["text"])
    assert "applies from the year beginning 2027-01-01" in policy and "charged to finance costs" in policy
    assert "IAS 8.30" in _note(pack, "policy")["refs"] and "ias8_new_standards" in _items(pack)


def test_early_application_and_main_business_choice() -> None:
    pack = _pack("2026-12", chosen="2026-01-01", interest_paid="operating")
    assert pack["ifrs18"]["early"] and pack["ifrs18"]["firstYear"]
    assert "earlier than required" in " ".join(_note(pack, "policy")["text"]) and "ifrs18_early" in _items(pack)
    cash = _note(pack, "cash")
    assert "Interest portion of lease payments (operating activities)" in _labels(cash["tables"][0]) and "34B-34D" in cash["text"][0]


def test_rulebook_drives_the_categories() -> None:
    pack = _pack("2027-12", params={"categories": {"short_term": "investing"}})
    labels = _labels(_note(pack, "pl")["tables"][0])
    assert labels.index("Investing category") < labels.index("Short-term lease expense") < labels.index("Financing category")


def test_variable_rent_is_operating_under_ifrs18() -> None:
    from komputy_workers.leases.disclosures import fy_first

    l1 = {**_lease("L1", "property", "2025-01-01", "2030-12-31", "1000000"), "variable": {"2027-05": Decimal("70000.00")}}
    x18 = ifrs18.status(fy_first("2027-12", 1), 1, None, None, None)
    pack = build([l1], "2027-12", 1, "RWF", {"shortTermClasses": ["property"]}, list(ITEMS), "Acme Ltd", x18)
    t = _note(pack, "pl")["tables"][0]
    labels = _labels(t)
    v, op = labels.index("Variable lease payments not in the liability"), labels.index("Lease amounts in operating profit")
    assert v < op and t["rows"][v]["values"][0] == "70000.00"
