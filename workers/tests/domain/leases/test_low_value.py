"""The low-value exemption as the rulebook states it (IFRS 16.B3-B8, BC100)."""

from decimal import Decimal as D

from komputy_workers.leases.common import exemption_of, low_value_issue
from komputy_workers.leases.rules import DEFAULTS

P = DEFAULTS["low_value_exemption"]
RATES = {"USD": {"2026-01": (D("1300"), D("1295")), "2026-06": (D("1400"), D("1390"))}, "EUR": {"2026-06": (D("1600"), D("1590"))}}


def test_form_values_and_stored_values_mean_the_same():
    assert exemption_of({"exemption": "short-term"}) == exemption_of({"exemption": "short_term"}) == "short_term"
    assert exemption_of({"exemption": "low-value"}) == "low_value"
    assert exemption_of({}) == exemption_of(None) == "none"


def test_a_building_or_a_car_is_never_low_value():
    for cls in ("property", "land", "vehicles"):
        assert "never a low-value asset" in (low_value_issue(P, cls, None, "RWF", "RWF", RATES, "2026-06") or "")
    assert low_value_issue(P, "it", None, "RWF", "RWF", RATES, "2026-06") is None


def test_value_when_new_against_the_reference_amount():
    # 5,000 USD at 1,400 = 7,000,000 RWF in June
    assert low_value_issue(P, "it", "6,900,000", "RWF", "RWF", RATES, "2026-06") is None
    assert "more than the 5,000 USD" in (low_value_issue(P, "it", "7,100,000", "RWF", "RWF", RATES, "2026-06") or "")
    # in March the January rate (1,300) is the latest held: 6,900,000 is over 6,500,000
    assert low_value_issue(P, "it", "6900000", "RWF", "RWF", RATES, "2026-03") is not None
    # a lease in EUR: 4,500 EUR = 7,200,000 RWF > 7,000,000
    assert low_value_issue(P, "equipment", "4500", "EUR", "RWF", RATES, "2026-06") is not None
    assert low_value_issue(P, "equipment", "4300", "EUR", "RWF", RATES, "2026-06") is None
    # a functional currency of USD needs no rate
    assert low_value_issue(P, "it", "5200", "USD", "USD", {}, "2026-06") is not None


def test_no_rate_means_no_comparison_and_the_rulebook_decides():
    assert low_value_issue(P, "it", "99999999", "RWF", "RWF", {}, "2026-06") is None  # no USD rate held: can't compare
    assert low_value_issue({**P, "neverLowValueClasses": []}, "vehicles", None, "RWF", "RWF", RATES, "2026-06") is None
    assert low_value_issue({**P, "referenceAmount": "10000"}, "it", "7100000", "RWF", "RWF", RATES, "2026-06") is None
    assert "as a number" in (low_value_issue(P, "it", "about 5k", "RWF", "RWF", RATES, "2026-06") or "")
