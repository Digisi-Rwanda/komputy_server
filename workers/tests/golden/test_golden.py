"""Golden: stress_test_data small/large/extreme through the pure domain pipeline, compared with RESULTS.txt.

Same calls as stress_test_data/check.py (the file RESULTS.txt was produced by): PD checklist, PD compute, LGD and
EAD checklists, prepare_inputs + run_ecl. Timings and memory are ignored; every status, row count and non-pass
criterion line (code, outcome, name, rationale[:160]) must match exactly. No DB, no S3.
"""

import os
import re
from pathlib import Path

import pandas as pd
import pytest

from komputy_workers.ecl.domain import ENGINE_VERSION, PD_METHOD
from komputy_workers.ecl.domain.ecl_pipeline import run_ecl
from komputy_workers.ecl.domain.ecl_rules import is_collateral_sheet, is_exposure_sheet, prepare_inputs
from komputy_workers.ecl.domain.pd_engine import compute_pd, is_pd_data_sheet, prepare_pd_frame
from komputy_workers.ecl.domain.validators.ecl_criteria import evaluate_ead, evaluate_lgd
from komputy_workers.ecl.domain.validators.pd_criteria import PdSourceSheet, PdThresholds, evaluate_pd_validation
from komputy_workers.ecl.domain.workbook import frames_from_workbooks, read_workbook_sheets

STRESS_DIR = Path(
    os.environ.get("KOMPUTY_STRESS_DATA", "/home/moses/Desktop/Coding/Development/Komputy/stress_test_data")
)
# Per size: PD/LGD/EAD workbooks + RESULTS.txt (expected totals). PD file name differs per size.
FILES = {
    "small": ["PD_2025_10_to_2026_09.xlsx", "LGD_2026_09.xlsx", "EAD_2026_09.xlsx", "RESULTS.txt"],
    "large": ["PD_2024_10_to_2026_09.xlsx", "LGD_2026_09.xlsx", "EAD_2026_09.xlsx", "RESULTS.txt"],
    "extreme": ["PD_2024_10_to_2026_09.xlsx", "LGD_2026_09.xlsx", "EAD_2026_09.xlsx", "RESULTS.txt"],
}
# komputy_server apps/runs/service._COLLATERAL_DEFAULTS (check.py's collateral parameters).
COLLATERAL_DEFAULTS = {
    "real estate": (15.0, 18), "residential property": (15.0, 18), "commercial property": (20.0, 24),
    "land": (20.0, 24), "motor vehicle": (25.0, 6), "vehicle": (25.0, 6), "cash deposit": (0.0, 0), "cash": (0.0, 0),
    "deposit": (0.0, 1), "corporate guarantee": (20.0, 12), "personal guarantee": (30.0, 12), "guarantee": (25.0, 12),
    "equipment": (30.0, 12), "machinery": (35.0, 12), "government bond": (5.0, 1), "bond": (10.0, 3),
    "stock": (30.0, 5), "shares": (30.0, 5), "insurance": (20.0, 6), "inventory": (50.0, 6), "receivables": (40.0, 3),
}
FALLBACK = (50.0, 24)
_TIMING = re.compile(r"\s+[\d.,]+ s\s+peak memory [\d,]+ MB$")


def _pd_latest(pd_frame: pd.DataFrame) -> pd.DataFrame:
    """apps/runs/ecl_validation._pd_latest."""
    prepared = prepare_pd_frame(pd_frame)
    last = prepared.sort_values("Reporting Month", kind="mergesort").groupby("Loan ID").tail(1)
    out = last[["Loan ID", "Staging", "Loan Amount"]].copy()
    out["Loan ID"] = out["Loan ID"].astype(str).str.strip()
    out["Loan Amount"] = pd.to_numeric(out["Loan Amount"], errors="coerce")
    return out


def _expected(text: str) -> list[str]:
    return [_TIMING.sub("", line).rstrip() for line in text.splitlines() if line.strip()]


def _actual(folder: Path, pd_name: str, lgd_name: str, ead_name: str) -> list[str]:
    out = [f"{folder.name}: 1 PD file(s), EAD and LGD"]
    stage = lambda label: out.append(f"  {label}")  # noqa: E731

    def show(criteria) -> None:  # type: ignore[no-untyped-def]
        for c in criteria:
            if c.outcome != "pass":
                out.append(f"    {c.code:<6} {c.outcome:<5} {c.name}: {c.rationale[:160]}".rstrip())

    pd_bytes = (folder / pd_name).read_bytes()
    sources = [PdSourceSheet(filename=pd_name, sheet_name=n, frame=f) for n, f in read_workbook_sheets(pd_bytes).items()]
    stage("read PD workbooks")
    segments: set[str] = set()
    for s in sources:
        segments |= set(s.frame["SEGMENT"].astype(str).str.strip())
    pd_check = evaluate_pd_validation(
        sources, allowed_segments=segments, thresholds=PdThresholds(), engine_version=ENGINE_VERSION,
        engine_method=PD_METHOD, file_count=1, combine_pd_files=True,
    )
    stage(f"PD checklist ({pd_check.status})")
    show(pd_check.criteria)

    pd_input = frames_from_workbooks([pd_bytes], keep_sheet=is_pd_data_sheet)
    pd_curve, _cure, _ = compute_pd(pd_input)
    stage(f"PD compute ({len(pd_input):,} rows -> {len(pd_curve):,} curve rows)")

    exposure = frames_from_workbooks([(folder / ead_name).read_bytes()], keep_sheet=is_exposure_sheet)
    collateral = frames_from_workbooks([(folder / lgd_name).read_bytes()], keep_sheet=is_collateral_sheet)
    types = [c for c in collateral.columns if c not in ("Customer ID", "Loan ID", "Outstanding Amount", "Effective Interest Rate (EIR)")]
    config = [
        {"name": t, "haircut": d[0] / 100, "time_to_realize": d[1] / 12}
        for t in types
        for d in [COLLATERAL_DEFAULTS.get(t.lower(), FALLBACK)]
    ]
    stage("read EAD and LGD")

    lgd = evaluate_lgd(collateral, config, exposure=exposure, pd_loan_ids=set(pd_input["Loan ID"].astype(str)),
                       engine_version=ENGINE_VERSION)
    stage(f"LGD checklist ({getattr(lgd, 'status', '')})")
    show(lgd.criteria)
    ead = evaluate_ead(exposure, collateral, config, pd_curve, pd_latest=_pd_latest(pd_input), run_reporting_date=None,
                       engine_version=ENGINE_VERSION)
    stage(f"EAD checklist ({getattr(ead, 'status', '')})")
    show(ead.criteria)

    prepared = prepare_inputs(exposure, collateral, config, None)
    stage("prepare inputs")
    run = run_ecl(prepared, pd_curve)
    stage(f"ECL compute ({len(run.rows):,} projection rows)")
    # The EA-20 line above carries Total ECL and coverage; tie the pipeline result to it as well.
    out.append(f"#total {run.total_ecl:,.2f} {run.coverage_ratio:.2%}")
    return out


@pytest.mark.golden
@pytest.mark.parametrize("size", list(FILES))
def test_golden(size: str) -> None:
    folder = STRESS_DIR / size
    pd_name, lgd_name, ead_name, results = FILES[size]
    if not (folder / results).is_file():
        pytest.skip(f"stress data not found at {folder}")
    expected = _expected((folder / results).read_text())
    actual = _actual(folder, pd_name, lgd_name, ead_name)
    total = actual.pop()
    assert [_TIMING.sub("", a) for a in actual] == expected
    ea20 = next(line for line in expected if line.lstrip().startswith("EA-20"))
    amount, coverage = total.split()[1:]
    assert f"Total ECL {amount} (coverage {coverage})" in ea20
