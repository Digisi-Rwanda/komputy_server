"""Pure checks for compute cancel (N3) and the LGD walkthrough detail persisted per loan (N1)."""

import json

from komputy_workers.ecl.compute import cancel_reason
from komputy_workers.ecl.persist import lgd_detail


def test_cancel_reason() -> None:
    assert cancel_reason(None, "pd") is None
    assert cancel_reason({"pd": {"status": "pending"}}, "pd") is None
    assert cancel_reason({"cancel": {"by": "Ana", "at": "x"}}, "lgd") == "Cancelled by Ana before the lgd stage."


def test_lgd_detail() -> None:
    row = {"Loan ID": "L1", "Collateral EIR": 0.1, "Outstanding Amount": 100.0, "Total Customer Exposure": 200.0,
           "Loan Proportion": 0.5, "Land": 1000.0, "Allocated Land": 500.0, "Discounted Land": 500 * 0.8 / 1.1 ** 2,
           "Cash": 10.0, "Allocated Cash": 5.0, "Discounted Cash": 0.0}
    d = json.loads(lgd_detail(row, {"Land": {"haircut": 0.2, "time_to_realize": 2.0}}))
    assert d["proportion"] == "0.5" and d["customerExposure"] == "200.0"
    land, cash = d["collateral"]
    assert land["type"] == "Land" and abs(float(land["factor"]) - 0.8 / 1.21) < 1e-12
    assert abs(float(land["allocated"]) * float(land["factor"]) - float(land["discounted"])) < 1e-9
    assert cash["haircut"] is None and float(cash["factor"]) == 0
