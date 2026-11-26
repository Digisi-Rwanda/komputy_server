"""Wire shapes of the validation results and PD preview, copied from komputy_server apps/runs/schemas.py.

Stored as jsonb (ecl_validation_jobs.result, ecl_pd_observation_snapshots.payload); the web renders them as is.
"""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel


class PdCriterionOut(BaseModel):
    id: str
    code: str
    name: str
    category: Literal["structural", "business", "info"]
    outcome: Literal["pass", "review", "block", "info"]
    rationale: str


class PdLoanPreviewOut(BaseModel):
    loan_id: str
    segment: str
    reporting_month: str
    reporting_month_key: str
    staging: int | str
    next_staging: int | str
    is_final_month: bool


class PdSegmentStatsOut(BaseModel):
    cure_rate: float
    loans_observed: int
    months_of_history: int


class PdSegmentPreviewOut(BaseModel):
    segment: str
    matrix: list[list[float]]
    amounts: list[list[str]]
    dest_labels: list[str]
    stats: PdSegmentStatsOut
    proportions: list[list[float]]
    observed_3: list[list[str]]
    normalized: list[list[float]]
    term_structure: list[list[list[float]]]


class PdPreviewOut(BaseModel):
    loans: list[PdLoanPreviewOut]
    segments: list[PdSegmentPreviewOut]
    engine_version: str


class PdValidationIssueOut(BaseModel):
    id: str
    level: Literal["warn", "block"]
    title: str
    location: str
    fix: str
    category: str | None = None


class PdValidationResultOut(BaseModel):
    status: Literal["ok", "warn", "blocking"]
    criteria: list[PdCriterionOut]
    pd_preview: PdPreviewOut
    issues: list[PdValidationIssueOut]


class ReconciliationOut(BaseModel):
    name: str
    expected: float
    actual: float
    difference: float
    passed: bool
    detail: str


class SummaryRowOut(BaseModel):
    key: str
    outstanding: float
    ecl: float
    coverage: float


class ExceptionOut(BaseModel):
    category: str
    dataset: str
    loanId: str
    customerId: str
    field: str
    value: str
    issue: str
    action: str


class EclTotalsOut(BaseModel):
    outstanding: float
    ecl: float
    eclBeforeCap: float
    coverage: float
    loans: int
    excludedRows: int
    cappedLoans: int


class CollateralParameterOut(BaseModel):
    name: str
    haircut: float | None
    years: float | None
    valid: bool


class LgdLoanOut(BaseModel):
    loanId: str
    customerId: str
    outstanding: float
    totalCustomerExposure: float
    proportion: float
    collateralEir: float
    collateral: dict[str, list[float]]
    discountedCollateral: float


class LgdPreviewOut(BaseModel):
    provisional: bool
    parameters: list[CollateralParameterOut]
    loans: list[LgdLoanOut]
    loanCount: int
    exceptions: list[ExceptionOut]
    exceptionCount: int


class LgdValidationResultOut(BaseModel):
    status: Literal["ok", "warn", "blocking"]
    criteria: list[PdCriterionOut]
    preview: LgdPreviewOut | None
    engine_version: str


class ExcludedLoanOut(BaseModel):
    loanId: str
    customerId: str
    outstanding: float | None
    reason: str


class EadLoanOut(BaseModel):
    loanId: str
    customerId: str
    segment: str
    stage: str
    treatment: str
    outstanding: float
    discountedCollateral: float
    rows: int
    eclBeforeCap: float
    totalEcl: float
    capped: bool


class RowTableOut(BaseModel):
    columns: list[str]
    data: list[list[float | int | str | None]]


class EadPreviewOut(BaseModel):
    reportingDate: str | None
    reportingDateSource: Literal["run", "file"]
    loans: list[EadLoanOut]
    loanCount: int
    rows: RowTableOut
    rowLoanCount: int
    totals: EclTotalsOut
    stageSummary: list[SummaryRowOut]
    segmentSummary: list[SummaryRowOut]
    reconciliation: list[ReconciliationOut]
    exceptions: list[ExceptionOut]
    exceptionCounts: dict[str, int]
    excluded: list[ExcludedLoanOut]


class EadValidationResultOut(BaseModel):
    status: Literal["ok", "warn", "blocking"]
    criteria: list[PdCriterionOut]
    preview: EadPreviewOut | None
    engine_version: str
