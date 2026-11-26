"""Job ecl.validate: PD, LGD or EAD validation of a run's uploads, tracked in ecl_validation_jobs.

Port of komputy_server apps/runs/{validation_jobs,pd_validation,ecl_validation}.py. The API records the job row
(queued, one active per run+scope) and enqueues; this worker runs it, stores the result or error on the row, sets
each upload's validation_status, and publishes `ecl.validation.updated` hints. Never raises (as run_job).
"""

from __future__ import annotations

import asyncio
import hashlib
from collections import Counter
from typing import Any

import numpy as np
import pandas as pd
import structlog
from sqlalchemy import RowMapping, case, func, select
from sqlalchemy.ext.asyncio import AsyncConnection

from komputy_workers.contracts import EclValidatePayload
from komputy_workers.ecl import common
from komputy_workers.ecl.common import EclError
from komputy_workers.ecl.domain import ENGINE_VERSION, PD_METHOD
from komputy_workers.ecl.domain.ecl_pipeline import ECL_BEFORE_CAP, ECL_CAPPED, TOTAL_ECL, EclRun
from komputy_workers.ecl.domain.ecl_rules import CUSTOMER_ID, ExceptionLine, is_collateral_sheet, is_exposure_sheet
from komputy_workers.ecl.domain.ecl_workbooks import row_detail_frame
from komputy_workers.ecl.domain.lgd_engine import (
    COLLATERAL_EIR,
    DISCOUNTED_COLLATERAL,
    LOAN_PROPORTION,
    TOTAL_CUSTOMER_EXPOSURE,
    allocated_col,
    discounted_col,
)
from komputy_workers.ecl.domain.pd_engine import compute_pd, is_pd_data_sheet, prepare_pd_frame
from komputy_workers.ecl.domain.pd_preview import PdLoanRow, PdPreview, PdSegmentPreview
from komputy_workers.ecl.domain.validators.base import ValidationIssue
from komputy_workers.ecl.domain.validators.ecl_criteria import evaluate_ead, evaluate_lgd
from komputy_workers.ecl.domain.validators.pd_criteria import (
    CriterionResult,
    PdSourceSheet,
    PdValidationOutcome,
    classify_sheets,
    evaluate_pd_validation,
)
from komputy_workers.ecl.domain.workbook import _key, read_workbook_sheets
from komputy_workers.ecl.schemas import (
    CollateralParameterOut,
    EadLoanOut,
    EadPreviewOut,
    EadValidationResultOut,
    EclTotalsOut,
    ExceptionOut,
    ExcludedLoanOut,
    LgdLoanOut,
    LgdPreviewOut,
    LgdValidationResultOut,
    PdCriterionOut,
    PdLoanPreviewOut,
    PdPreviewOut,
    PdSegmentPreviewOut,
    PdSegmentStatsOut,
    PdValidationIssueOut,
    PdValidationResultOut,
    ReconciliationOut,
    RowTableOut,
    SummaryRowOut,
)
from komputy_workers.kernel.enums import UploadKind, ValidationStatus
from komputy_workers.runtime.db import table, tenant_tx
from komputy_workers.runtime.events import publish
from komputy_workers.runtime.registry import JobContext, job
from komputy_workers.runtime.storage import get_bytes

log = structlog.get_logger("ecl.validate")

_STATUS_TO_UPLOAD_STATUS = {
    "ok": ValidationStatus.OK.value,
    "warn": ValidationStatus.WARN.value,
    "blocking": ValidationStatus.ERROR.value,
}
# shortcut: previews send at most this much; the downloads carry everything.
# Upgrade to server-side paging if reviewers need to browse huge books in the UI.
MAX_PREVIEW_LOANS = 5_000
MAX_PREVIEW_ROWS = 20_000
MAX_PREVIEW_EXCEPTIONS = 1_000


# ── wire mapping (pd_validation) ─────────────────────────────────────────────


def _issue_id(issue: ValidationIssue) -> str:
    return hashlib.sha256(f"{issue.title}:{issue.location}".encode()).hexdigest()[:12]


def criterion_out(c: CriterionResult) -> PdCriterionOut:
    return PdCriterionOut(
        id=c.id, code=c.code, name=c.name, category=c.category, outcome=c.outcome, rationale=c.rationale
    )


def _loan_out(row: PdLoanRow) -> PdLoanPreviewOut:
    return PdLoanPreviewOut(
        loan_id=row.loan_id,
        segment=row.segment,
        reporting_month=row.reporting_month,
        reporting_month_key=row.reporting_month_key,
        staging=row.staging,
        next_staging=row.next_staging,
        is_final_month=row.is_final_month,
    )


def _segment_out(segment: PdSegmentPreview) -> PdSegmentPreviewOut:
    return PdSegmentPreviewOut(
        segment=segment.segment,
        matrix=segment.matrix,
        amounts=segment.amounts,
        dest_labels=segment.dest_labels,
        stats=PdSegmentStatsOut(
            cure_rate=segment.stats.cure_rate,
            loans_observed=segment.stats.loans_observed,
            months_of_history=segment.stats.months_of_history,
        ),
        proportions=segment.proportions,
        observed_3=segment.observed_3,
        normalized=segment.normalized,
        term_structure=segment.term_structure,
    )


def preview_out(preview: PdPreview) -> PdPreviewOut:
    return PdPreviewOut(
        loans=[_loan_out(r) for r in preview.loans],
        segments=[_segment_out(s) for s in preview.segments],
        engine_version=preview.engine_version,
    )


def _result_out(outcome: PdValidationOutcome) -> PdValidationResultOut:
    return PdValidationResultOut(
        status=outcome.status,
        criteria=[criterion_out(c) for c in outcome.criteria],
        pd_preview=preview_out(outcome.preview),
        issues=[
            PdValidationIssueOut(
                id=_issue_id(i), level=i.level, title=i.title, location=i.location, fix=i.fix, category=i.category
            )
            for i in outcome.issues
        ],
    )


def _prescan_segments(sources: list[PdSourceSheet]) -> set[str]:
    data_sheets, _malformed, _skipped = classify_sheets(sources)
    found: set[str] = set()
    for source in data_sheets:
        values = source.frame["SEGMENT"].dropna().astype(str).str.strip()
        found.update(v for v in values if v)
    return found


async def load_pd_sources(rows: list[RowMapping]) -> list[PdSourceSheet]:
    """Every PD upload's sheets in created_at then sheet order (decides dedup downstream)."""
    sources: list[PdSourceSheet] = []
    for upload in rows:
        content = await get_bytes(upload["storage_path"])
        try:
            sheets = await asyncio.to_thread(read_workbook_sheets, content)
        except Exception as exc:
            raise EclError(
                "INVALID_FILE", f"'{upload['original_filename']}' could not be read as an .xlsx workbook.", 422
            ) from exc
        for name, frame in sheets.items():
            sources.append(PdSourceSheet(filename=upload["original_filename"], sheet_name=name, frame=frame))
    return sources


# ── PD ───────────────────────────────────────────────────────────────────────


async def validate_pd(tenant_id: str, run_id: str, user_id: str) -> tuple[PdValidationResultOut, list[str], bool]:
    async with tenant_tx(tenant_id) as conn:
        run = await common.get_run(conn, tenant_id, run_id)
        pd_rows = await common.uploads(conn, run_id, UploadKind.PD.value)
        if not pd_rows:
            raise EclError("NO_PD_UPLOADS", "Upload at least one PD file before validating PD.", 400)
        sources = await load_pd_sources(pd_rows)
        # Segments seen in the data are provisioned so PD-07 does not block a first-time workspace.
        allowed = await common.allowed_segments(conn, tenant_id)
        new_segments = _prescan_segments(sources) - allowed
        if new_segments:
            try:
                async with conn.begin_nested():
                    await common.auto_provision_segments(
                        conn, tenant_id, user_id or run["created_by_user_id"], new_segments
                    )
                allowed |= new_segments
            except Exception as exc:
                log.warning("pd_validate_provision_failed", tenant_id=tenant_id, error=str(exc))
        thresholds = await common.resolve_pd_thresholds(conn, tenant_id)

    outcome = await asyncio.to_thread(
        evaluate_pd_validation,
        sources,
        allowed_segments=allowed,
        thresholds=thresholds,
        engine_version=ENGINE_VERSION,
        engine_method=PD_METHOD,
        file_count=len(pd_rows),
        # PD-scoped validate previews every PD file; EC-18 states any divergence from the combine flag.
        combine_pd_files=run["combine_pd_files"],
    )
    log.info("pd_validate_complete", run_id=run_id, status=outcome.status, issues=len(outcome.issues))
    return _result_out(outcome), [r["id"] for r in pd_rows], False


# ── LGD / EAD (ecl_validation) ───────────────────────────────────────────────


async def _pd_inputs(run: RowMapping, rows: list[RowMapping], *, curve: bool) -> tuple[pd.DataFrame, pd.DataFrame | None]:
    """PD loan rows and, when asked, the PD curve exactly as compute builds it."""
    frame = await common.frame(common.pd_uploads_for_compute(run, rows), is_pd_data_sheet)
    if frame.empty:
        return frame, None
    return frame, ((await asyncio.to_thread(compute_pd, frame))[0] if curve else None)


def _exception_out(e: ExceptionLine) -> ExceptionOut:
    return ExceptionOut(
        category=e.category,
        dataset=e.dataset,
        loanId=e.loan_id,
        customerId=e.customer_id,
        field=e.field,
        value=e.value,
        issue=e.issue,
        action=e.action,
    )


def _f(v: Any) -> float:
    return 0.0 if v is None or pd.isna(v) else float(v)


async def validate_lgd(tenant_id: str, run_id: str, user_id: str) -> tuple[LgdValidationResultOut, list[str], bool]:
    async with tenant_tx(tenant_id) as conn:
        run = await common.get_run(conn, tenant_id, run_id)
        lgd_rows = await common.uploads(conn, run_id, UploadKind.LGD.value)
        if not lgd_rows:
            raise EclError("NO_LGD_UPLOADS", "Upload the LGD (collateral) file before validating it.", 400)
        ead_rows = await common.uploads(conn, run_id, UploadKind.EAD.value)
        pd_rows = await common.uploads(conn, run_id, UploadKind.PD.value)
        config = await common.collateral_parameters(conn, tenant_id)

    collateral = await common.frame(lgd_rows, is_collateral_sheet)
    exposure = await common.frame(ead_rows, is_exposure_sheet) if ead_rows else None
    pd_frame, _ = await _pd_inputs(run, pd_rows, curve=False)
    pd_ids = set(pd_frame["Loan ID"].dropna().astype(str).str.strip()) if "Loan ID" in pd_frame else set()

    outcome = await asyncio.to_thread(
        evaluate_lgd,
        collateral,
        config,
        exposure=exposure if exposure is not None and not exposure.empty else None,
        pd_loan_ids=pd_ids,
        engine_version=ENGINE_VERSION,
    )
    preview = None
    if outcome.status != "blocking" or not outcome.lgd.empty:
        prepared, lgd = outcome.prepared, outcome.lgd
        by_name = {_key(c["name"]): c for c in config}
        params = [
            CollateralParameterOut(
                name=t,
                haircut=by_name[_key(t)]["haircut"] if _key(t) in by_name else None,
                years=by_name[_key(t)]["time_to_realize"] if _key(t) in by_name else None,
                valid=t in prepared.parameters,
            )
            for t in prepared.collateral_types
        ]
        loans = [
            LgdLoanOut(
                loanId=str(r["Loan ID"]),
                customerId=str(r[CUSTOMER_ID]),
                outstanding=_f(r["Outstanding Amount"]),
                totalCustomerExposure=_f(r[TOTAL_CUSTOMER_EXPOSURE]),
                proportion=_f(r[LOAN_PROPORTION]),
                collateralEir=_f(r[COLLATERAL_EIR]),
                collateral={
                    t: [_f(r[t]), _f(r[allocated_col(t)]), _f(r[discounted_col(t)])] for t in prepared.collateral_types
                },
                discountedCollateral=_f(r[DISCOUNTED_COLLATERAL]),
            )
            for _, r in lgd.head(MAX_PREVIEW_LOANS).iterrows()
        ]
        exceptions = [e for e in prepared.exceptions if e.dataset != "Exposure"]
        preview = LgdPreviewOut(
            provisional=outcome.provisional,
            parameters=params,
            loans=loans,
            loanCount=len(lgd),
            exceptions=[_exception_out(e) for e in exceptions[:MAX_PREVIEW_EXCEPTIONS]],
            exceptionCount=len(exceptions),
        )
    log.info("lgd_validate_complete", run_id=run_id, status=outcome.status, provisional=outcome.provisional)
    result = LgdValidationResultOut(
        status=outcome.status,  # type: ignore[arg-type]
        criteria=[criterion_out(c) for c in outcome.criteria],
        preview=preview,
        engine_version=ENGINE_VERSION,
    )
    return result, [r["id"] for r in lgd_rows], True


def _pd_latest(pd_frame: pd.DataFrame) -> pd.DataFrame:
    if pd_frame.empty:
        return pd.DataFrame(columns=["Loan ID", "Staging", "Loan Amount"])
    prepared = prepare_pd_frame(pd_frame)
    last = prepared.sort_values("Reporting Month", kind="mergesort").groupby("Loan ID").tail(1)
    out = last[["Loan ID", "Staging", "Loan Amount"]].copy()
    out["Loan ID"] = out["Loan ID"].astype(str).str.strip()
    out["Loan Amount"] = pd.to_numeric(out["Loan Amount"], errors="coerce")
    return out


def _cell(v: Any) -> float | int | str | None:
    if v is None or (not isinstance(v, str) and pd.isna(v)):
        return None
    if isinstance(v, pd.Timestamp):
        return v.date().isoformat()
    if isinstance(v, np.integer):
        return int(v)
    if isinstance(v, np.floating):
        return float(v)
    return v


def summary_rows(tbl: pd.DataFrame, key: str) -> list[SummaryRowOut]:
    return [
        SummaryRowOut(
            key=str(r[key]), outstanding=_f(r["Outstanding Amount"]), ecl=_f(r["ECL"]), coverage=_f(r["ECL Coverage Ratio"])
        )
        for _, r in tbl.iterrows()
    ]


def ead_preview(run: EclRun, reporting_date_source: str) -> EadPreviewOut:
    summary = run.loan_summary
    rows = run.rows
    first = rows.drop_duplicates("Loan ID").set_index("Loan ID")
    counts = rows.groupby("Loan ID").size()
    loans = [
        EadLoanOut(
            loanId=str(r["Loan ID"]),
            customerId=str(r[CUSTOMER_ID]),
            segment=str(r["SEGMENT"]),
            stage=str(r["Stage"]),
            treatment=str(first.at[r["Loan ID"], "Treatment"]),
            outstanding=_f(r["Outstanding Amount"]),
            discountedCollateral=_f(r[DISCOUNTED_COLLATERAL]),
            rows=int(counts.get(r["Loan ID"], 0)),
            eclBeforeCap=_f(r[ECL_BEFORE_CAP]),
            totalEcl=_f(r[TOTAL_ECL]),
            capped=r[ECL_CAPPED] == "Yes",
        )
        for _, r in summary.head(MAX_PREVIEW_LOANS).iterrows()
    ]
    detail = row_detail_frame(run)
    # Whole loans only, up to the row budget.
    sizes = detail.groupby("Loan ID", sort=False).size().cumsum()
    keep = set(sizes[sizes <= MAX_PREVIEW_ROWS].index)
    shown = detail[detail["Loan ID"].isin(keep)]
    excluded = run.prepared.excluded
    prepared_rep = run.prepared.reporting_date
    return EadPreviewOut(
        reportingDate=prepared_rep.date().isoformat() if prepared_rep is not None else None,
        reportingDateSource=reporting_date_source,  # type: ignore[arg-type]
        loans=loans,
        loanCount=len(summary),
        rows=RowTableOut(
            columns=list(shown.columns),
            data=[[_cell(v) for v in row] for row in shown.itertuples(index=False, name=None)],
        ),
        rowLoanCount=len(keep),
        totals=EclTotalsOut(
            outstanding=run.total_outstanding,
            ecl=run.total_ecl,
            eclBeforeCap=float(summary[ECL_BEFORE_CAP].sum()),
            coverage=run.coverage_ratio,
            loans=len(summary),
            excludedRows=len(excluded),
            cappedLoans=int((summary[ECL_CAPPED] == "Yes").sum()),
        ),
        stageSummary=summary_rows(run.stage_summary, "Stage"),
        segmentSummary=summary_rows(run.segment_summary, "SEGMENT"),
        reconciliation=[
            ReconciliationOut(
                name=c.name, expected=c.expected, actual=c.actual, difference=c.difference, passed=c.passed, detail=c.detail
            )
            for c in run.reconciliation
        ],
        exceptions=[_exception_out(e) for e in run.exceptions[:MAX_PREVIEW_EXCEPTIONS]],
        exceptionCounts=dict(Counter(e.category for e in run.exceptions)),
        excluded=[
            ExcludedLoanOut(
                loanId="" if pd.isna(r["Loan ID"]) else str(r["Loan ID"]),
                customerId="" if pd.isna(r[CUSTOMER_ID]) else str(r[CUSTOMER_ID]),
                outstanding=None if pd.isna(r["Outstanding Amount"]) else float(r["Outstanding Amount"]),
                reason=str(r["Reason"]),
            )
            for _, r in excluded.head(MAX_PREVIEW_EXCEPTIONS).iterrows()
        ],
    )


async def build_ead_validation(tenant_id: str, run_id: str) -> tuple[Any, list[RowMapping], RowMapping]:
    """Everything EAD validation and its export need, from the stored uploads."""
    async with tenant_tx(tenant_id) as conn:
        run = await common.get_run(conn, tenant_id, run_id)
        ead_rows = await common.uploads(conn, run_id, UploadKind.EAD.value)
        lgd_rows = await common.uploads(conn, run_id, UploadKind.LGD.value)
        pd_rows = await common.uploads(conn, run_id, UploadKind.PD.value)
        config = await common.collateral_parameters(conn, tenant_id)
    if not ead_rows:
        raise EclError("NO_EAD_UPLOADS", "Upload the EAD (exposure) file before validating it.", 400)
    if not lgd_rows:
        raise EclError("NO_LGD_UPLOADS", "Upload and validate LGD before EAD.", 400)
    exposure = await common.frame(ead_rows, is_exposure_sheet)
    collateral = await common.frame(lgd_rows, is_collateral_sheet)
    pd_frame, curve = await _pd_inputs(run, pd_rows, curve=True)
    if curve is None:
        raise EclError("NO_PD_UPLOADS", "Upload and validate PD before EAD.", 400)
    outcome = await asyncio.to_thread(
        evaluate_ead,
        exposure,
        collateral,
        config,
        curve,
        pd_latest=_pd_latest(pd_frame),
        run_reporting_date=run["reporting_date"],
        engine_version=ENGINE_VERSION,
    )
    return outcome, ead_rows, run


async def validate_ead(tenant_id: str, run_id: str, user_id: str) -> tuple[EadValidationResultOut, list[str], bool]:
    outcome, ead_rows, _run = await build_ead_validation(tenant_id, run_id)
    preview = await asyncio.to_thread(ead_preview, outcome.run, outcome.reporting_date_source) if outcome.run else None
    log.info("ead_validate_complete", run_id=run_id, status=outcome.status, loans=preview.loanCount if preview else 0)
    result = EadValidationResultOut(
        status=outcome.status,  # type: ignore[arg-type]
        criteria=[criterion_out(c) for c in outcome.criteria],
        preview=preview,
        engine_version=ENGINE_VERSION,
    )
    return result, [r["id"] for r in ead_rows], True


# ── job ──────────────────────────────────────────────────────────────────────

_RUNNERS = {"pd": validate_pd, "lgd": validate_lgd, "ead": validate_ead}


async def _set_job(conn: AsyncConnection, job_id: str, **values: Any) -> None:
    j = table("ecl_validation_jobs")
    await conn.execute(j.update().where(j.c.id == job_id).values(updated_at=func.now(), **values))


async def _record_uploads(conn: AsyncConnection, ids: list[str], status: str, reset_accepted: bool) -> None:
    """Upload validation_status; LGD/EAD drop an acceptance only when the status changed (ecl_validation._record)."""
    if not ids:
        return
    u = table("ecl_run_uploads")
    new = _STATUS_TO_UPLOAD_STATUS[status]
    values: dict[str, Any] = {"validation_status": new}
    if reset_accepted:
        values["warnings_accepted"] = case(
            (u.c.validation_status.is_distinct_from(new), False), else_=u.c.warnings_accepted
        )
    await conn.execute(u.update().where(u.c.id.in_(ids)).values(**values))


async def _fill_upload_meta(tenant_id: str, run_id: str) -> None:
    """sha256 / sheet_count / row_count for uploads the API stored without them (it never reads the bytes)."""
    u = table("ecl_run_uploads")
    async with tenant_tx(tenant_id) as conn:
        rows = (await conn.execute(
            select(u.c.id, u.c.storage_path).where(u.c.run_id == run_id, (u.c.sha256 == "") | u.c.row_count.is_(None))
        )).mappings().all()
    for r in rows:
        content = await get_bytes(r["storage_path"])
        values: dict[str, Any] = {"sha256": hashlib.sha256(content).hexdigest()}
        try:
            sheets = await asyncio.to_thread(read_workbook_sheets, content)
            values |= {"sheet_count": len(sheets), "row_count": sum(len(f) for f in sheets.values())}
        except Exception:  # noqa: S110 -- unreadable file: the runner reports it; keep the hash
            pass
        async with tenant_tx(tenant_id) as conn:
            await conn.execute(u.update().where(u.c.id == r["id"]).values(**values))


@job("ecl.validate")
async def validate(payload: EclValidatePayload, ctx: JobContext) -> dict[str, Any]:
    t, rid, jid, scope = payload.tenantId, payload.runId, payload.jobId, payload.scope
    hint = {"runId": rid, "scope": scope, "jobId": jid}
    async with tenant_tx(t) as conn:
        await _set_job(conn, jid, status="running")
    await publish(t, "ecl.validation.updated", {**hint, "status": "running"})

    outcome: str | None = None
    try:
        async with tenant_tx(t) as conn:
            run = await common.get_run(conn, t, rid)
        user_id = payload.requestedBy or run["created_by_user_id"]
        await _fill_upload_meta(t, rid)
        result, upload_ids, reset_accepted = await _RUNNERS[scope](t, rid, user_id)
        outcome = result.status
        async with tenant_tx(t) as conn:
            await _record_uploads(conn, upload_ids, result.status, reset_accepted)
            await _set_job(conn, jid, status="complete", result=result.model_dump(mode="json"))
        status = "complete"
        log.info("validation_job_complete", job_id=jid, run_id=rid, scope=scope, status=result.status)
    except EclError as exc:
        status = "error"
        async with tenant_tx(t) as conn:
            await _set_job(conn, jid, status="error", error={"code": exc.code, "detail": exc.message, "status": exc.status})
        log.info("validation_job_rejected", job_id=jid, run_id=rid, scope=scope, code=exc.code)
    except Exception as exc:
        status = "error"
        async with tenant_tx(t) as conn:
            await _set_job(
                conn,
                jid,
                status="error",
                error={
                    "code": "VALIDATION_FAILED",
                    "detail": "Validation failed unexpectedly. Try again; if it repeats, contact support.",
                    "status": 500,
                },
            )
        log.error("validation_job_failed", job_id=jid, run_id=rid, scope=scope, exc_info=exc)
    await publish(t, "ecl.validation.updated", {**hint, "status": status, "outcome": outcome})
    return {"jobId": jid, "status": status, "outcome": outcome}


__all__ = ["build_ead_validation", "load_pd_sources", "preview_out", "validate"]
