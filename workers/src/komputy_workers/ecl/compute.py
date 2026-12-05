"""Job ecl.compute: prepare -> pd -> lgd -> ead -> ecl -> reconcile, then persist in one transaction.

Port of komputy_server apps/runs/jobs.py (_pd_main, _lgd_main, _ead_ecl_main, _compute_ecl). The original ran PD and
LGD concurrently and recomputed the PD curve in the ECL stage; compute_pd/compute_lgd are deterministic, so one
sequential pass gives identical numbers. Per-stage state goes to ecl_runs.engine_progress with an atomic jsonb_set
(same {status, started_at, finished_at, elapsed_ms} shape as the original), each stage followed by an
`ecl.run.progress` hint. Results + run status `needs_review` + outbox follow-ups are one transaction.
"""

from __future__ import annotations

import asyncio
import gc
import json
from datetime import UTC, datetime
from decimal import Decimal
from typing import Any
from uuid import uuid4

import structlog
from sqlalchemy import RowMapping, select, text
from sqlalchemy.ext.asyncio import AsyncConnection

from komputy_workers.contracts import EclComputePayload
from komputy_workers.ecl import common, persist
from komputy_workers.ecl.common import EclError
from komputy_workers.ecl.domain import ENGINE_VERSION
from komputy_workers.ecl.domain.ecl_pipeline import run_ecl
from komputy_workers.ecl.domain.ecl_rules import is_collateral_sheet, is_exposure_sheet, prepare_inputs
from komputy_workers.ecl.domain.lgd_engine import compute_lgd
from komputy_workers.ecl.domain.pd_engine import compute_pd, is_pd_data_sheet
from komputy_workers.kernel.enums import UploadKind
from komputy_workers.runtime.db import table, tenant_tx
from komputy_workers.runtime.errors import UserFacingError
from komputy_workers.runtime.events import outbox_add, publish
from komputy_workers.runtime.heartbeat import VERSION as WORKER_VERSION
from komputy_workers.runtime.registry import JobContext, job

log = structlog.get_logger("ecl.compute")

STAGES = ("prepare", "pd", "lgd", "ead", "ecl", "reconcile")
# Run status while a stage runs (ecl_run_status enum).
STAGE_STATUS = {
    "prepare": "computing",
    "pd": "pd_running",
    "lgd": "lgd_running",
    "ead": "ead_running",
    "ecl": "ead_running",
    "reconcile": "ead_running",
}
STARTABLE = ("queued",)


def _iso_now() -> str:
    return datetime.now(UTC).isoformat()


def initial_engine_progress() -> dict[str, dict[str, Any]]:
    return {s: {"status": "pending", "started_at": None, "finished_at": None, "elapsed_ms": None} for s in STAGES}


async def stage_update(conn: AsyncConnection, run_id: str, stage: str, stage_data: dict[str, Any], **run_values: Any) -> None:
    """Atomically merge one stage key into engine_progress with jsonb_set (no read-modify-write race)."""
    sets = [
        "engine_progress = jsonb_set(coalesce(engine_progress, '{}'::jsonb), cast(:path as text[]), "
        "cast(:stage_data as jsonb), true)"
    ]
    params: dict[str, Any] = {"run_id": run_id, "path": [stage], "stage_data": json.dumps(stage_data)}
    for col, val in run_values.items():
        if isinstance(val, (list, dict)):
            sets.append(f"{col} = cast(:{col} as jsonb)")
            params[col] = json.dumps(val)
        else:
            sets.append(f"{col} = :{col}")
            params[col] = val
    sql = f"UPDATE ecl_runs SET {', '.join(sets)}, updated_at = now() WHERE id = :run_id"  # noqa: S608 -- column names from code
    if "status" in run_values:
        sql = sql.replace("status = :status", "status = cast(:status as ecl_run_status)")
    await conn.execute(text(sql), params)


def cancel_reason(progress: Any, stage: str) -> str | None:
    """Message for a cancel the API flagged in engine_progress.cancel ({by, at}); None when not cancelled."""
    c = progress.get("cancel") if isinstance(progress, dict) else None
    if not c:
        return None
    return f"Cancelled by {c.get('by') or 'a user'} before the {stage} stage."


async def _stage(tenant_id: str, run_id: str, stage: str, data: dict[str, Any], pct: float, **run_values: Any) -> None:
    async with tenant_tx(tenant_id) as conn:
        if data["status"] == "running":  # between stages: honour POST /compute/cancel
            progress = (await conn.execute(text("SELECT engine_progress FROM ecl_runs WHERE id = :id"), {"id": run_id})).scalar()
            if reason := cancel_reason(progress, stage):
                raise UserFacingError("EC-CANCEL", reason)
        await stage_update(conn, run_id, stage, data, **run_values)
    await publish(tenant_id, "ecl.run.progress", {"runId": run_id, "stage": stage, "status": data["status"], "pct": pct})


def _elapsed(started: str, finished: str) -> int:
    return int((datetime.fromisoformat(finished) - datetime.fromisoformat(started)).total_seconds() * 1000)


async def load_inputs(tenant_id: str, run: RowMapping) -> dict[str, Any]:
    """Downloads + spec input rules + PD frame: what every later stage reads (jobs._prepare_ecl_inputs)."""
    async with tenant_tx(tenant_id) as conn:
        ead_rows = await common.uploads(conn, run["id"], UploadKind.EAD.value)
        lgd_rows = await common.uploads(conn, run["id"], UploadKind.LGD.value)
        pd_rows = await common.uploads(conn, run["id"], UploadKind.PD.value)
        config = await common.collateral_parameters(conn, tenant_id)
    if not ead_rows:
        raise EclError("MISSING_UPLOADS", "No EAD uploads found for run")
    if not lgd_rows:
        raise EclError("MISSING_UPLOADS", "No LGD uploads found for run")
    if not pd_rows:
        raise EclError("MISSING_UPLOADS", "No PD uploads found for run")
    from komputy_workers.ecl.domain.workbook import frames_from_workbooks

    exposure = await asyncio.to_thread(frames_from_workbooks, await common.download(ead_rows), is_exposure_sheet)
    collateral = await asyncio.to_thread(frames_from_workbooks, await common.download(lgd_rows), is_collateral_sheet)
    prepared = await asyncio.to_thread(prepare_inputs, exposure, collateral, config, run["reporting_date"])
    pd_rows_used = common.pd_uploads_for_compute(run, pd_rows)
    pd_input = await asyncio.to_thread(frames_from_workbooks, await common.download(pd_rows_used), is_pd_data_sheet)
    return {
        "prepared": prepared,
        "pd_input": pd_input,
        "ead_uploads": ead_rows,
        "lgd_uploads": lgd_rows,
        "pd_uploads": pd_rows_used,
        "collateral_config": config,
    }


async def compute_ecl(tenant_id: str, run: RowMapping) -> dict[str, Any]:
    """Inputs + exact PD curve + the full spec pipeline (jobs._compute_ecl); deterministic, so workbooks rebuild it."""
    inputs = await load_inputs(tenant_id, run)
    pd_output, cure_rates, intermediates = await asyncio.to_thread(compute_pd, inputs.pop("pd_input"))
    ecl = await asyncio.to_thread(run_ecl, inputs["prepared"], pd_output)
    return {**inputs, "ecl": ecl, "pd_output": pd_output, "cure_rates": cure_rates, "intermediates": intermediates}


def input_hashes(rows: list[RowMapping]) -> dict[str, Any]:
    """sha256 of every upload, ordered kind then created_at (jobs._input_hashes), plus the worker build."""
    ordered = sorted(rows, key=lambda r: (r["kind"], r["created_at"]))
    return {
        "engine": ENGINE_VERSION,
        "worker": WORKER_VERSION,
        "uploads": [{"id": r["id"], "kind": r["kind"], "filename": r["original_filename"], "sha256": r["sha256"]} for r in ordered],
        "joined": ",".join(r["sha256"] for r in ordered),
    }


async def _mark_failed(tenant_id: str, run: RowMapping, stage: str, exc: Exception) -> None:
    message = exc.message if isinstance(exc, UserFacingError) else str(exc)
    async with tenant_tx(tenant_id) as conn:
        await stage_update(
            conn,
            run["id"],
            stage,
            {"status": "error", "started_at": None, "finished_at": _iso_now(), "elapsed_ms": None},
            status="failed",
            failure_stage=stage,
            failure_message=message[:2000],
            failure_ref=str(uuid4()),
            finished_at=datetime.now(UTC),
        )
        # notify_run_failed + audit RUN_FAILED of the original: Nest's notify.dispatch delivers and audits.
        await outbox_add(
            conn,
            "notify.dispatch",
            {
                "tenantId": tenant_id,
                "event": "ecl.run.failed",
                "data": {"runId": run["id"], "runName": run["name"], "userId": run["created_by_user_id"],
                         "stage": stage, "message": message[:500]},
            },
            tenant_id=tenant_id,
        )
    await publish(tenant_id, "ecl.run.failed", {"runId": run["id"], "stage": stage}, user_id=run["created_by_user_id"])


@job("ecl.compute")
async def compute(payload: EclComputePayload, ctx: JobContext) -> dict[str, Any]:
    t, rid = payload.tenantId, payload.runId
    async with tenant_tx(t) as conn:
        runs = table("ecl_runs")
        run = (
            (await conn.execute(select(runs).where(runs.c.id == rid, runs.c.tenant_id == t, runs.c.deleted_at.is_(None)).with_for_update()))
            .mappings()
            .first()
        )
        if run is None:
            raise EclError("RESOURCE_NOT_FOUND", "Run not found.", 404)
        if run["status"] not in STARTABLE:
            # One compute per run: a duplicate delivery or a double click never starts a second pipeline.
            raise EclError("RUN_NOT_QUEUED", f"Run is {run['status']}, not queued for compute.", 409)
        await conn.execute(
            text(
                "UPDATE ecl_runs SET status = 'computing', engine_progress = cast(:p as jsonb), started_at = now(),"
                " failure_stage = NULL, failure_message = NULL, failure_ref = NULL, finished_at = NULL,"
                " updated_at = now() WHERE id = :id"
            ),
            {"p": json.dumps(initial_engine_progress()), "id": rid},
        )

    active = "prepare"
    try:
        # prepare
        s0 = _iso_now()
        await _stage(t, rid, "prepare", {"status": "running", "started_at": s0, "finished_at": None, "elapsed_ms": None}, 0, status="computing")
        inputs = await load_inputs(t, run)
        prepared = inputs["prepared"]
        async with tenant_tx(t) as conn:
            all_uploads = await common.uploads(conn, rid)
        hashes = input_hashes(all_uploads)
        f0 = _iso_now()
        await _stage(t, rid, "prepare", {"status": "complete", "started_at": s0, "finished_at": f0, "elapsed_ms": _elapsed(s0, f0)}, 10)

        # pd
        active = "pd"
        s1 = _iso_now()
        await _stage(t, rid, "pd", {"status": "running", "started_at": s1, "finished_at": None, "elapsed_ms": None}, 10, status=STAGE_STATUS["pd"])
        pd_output, _cure_rates, intermediates = await asyncio.to_thread(compute_pd, inputs.pop("pd_input"))
        gc.collect()
        f1 = _iso_now()
        await _stage(t, rid, "pd", {"status": "complete", "started_at": s1, "finished_at": f1, "elapsed_ms": _elapsed(s1, f1)}, 35)

        # lgd
        active = "lgd"
        s2 = _iso_now()
        await _stage(t, rid, "lgd", {"status": "running", "started_at": s2, "finished_at": None, "elapsed_ms": None}, 35, status=STAGE_STATUS["lgd"])
        lgd_output = await asyncio.to_thread(compute_lgd, prepared)
        f2 = _iso_now()
        await _stage(t, rid, "lgd", {"status": "complete", "started_at": s2, "finished_at": f2, "elapsed_ms": _elapsed(s2, f2)}, 50)

        # ead (month by month projection inside run_ecl)
        active = "ead"
        s3 = _iso_now()
        await _stage(t, rid, "ead", {"status": "running", "started_at": s3, "finished_at": None, "elapsed_ms": None}, 50, status=STAGE_STATUS["ead"])
        ecl = await asyncio.to_thread(run_ecl, prepared, pd_output)
        f3 = _iso_now()
        await _stage(t, rid, "ead", {"status": "complete", "started_at": s3, "finished_at": f3, "elapsed_ms": _elapsed(s3, f3)}, 75)

        # ecl (per loan totals)
        active = "ecl"
        s4 = _iso_now()
        await _stage(t, rid, "ecl", {"status": "running", "started_at": s4, "finished_at": None, "elapsed_ms": None}, 75)
        total_ecl = Decimal(str(ecl.total_ecl))
        total_outstanding = Decimal(str(ecl.total_outstanding))
        coverage_ratio = Decimal(str(ecl.coverage_ratio))
        run_warnings = [
            f"{e.category} · {e.loan_id or e.customer_id or e.dataset} · {e.issue} → {e.action}" for e in ecl.exceptions[:50]
        ]
        f4 = _iso_now()
        await _stage(t, rid, "ecl", {"status": "complete", "started_at": s4, "finished_at": f4, "elapsed_ms": _elapsed(s4, f4)}, 85)

        # reconcile + persist (one transaction: results, run status, outbox)
        active = "reconcile"
        s5 = _iso_now()
        await _stage(t, rid, "reconcile", {"status": "running", "started_at": s5, "finished_at": None, "elapsed_ms": None}, 85)
        reconciliation = [
            {"name": c.name, "expected": c.expected, "actual": c.actual, "difference": c.difference, "passed": c.passed, "detail": c.detail}
            for c in ecl.reconciliation
        ]
        reporting_date = prepared.reporting_date.date() if prepared.reporting_date is not None else None
        loans = len(ecl.loan_summary)
        f5 = _iso_now()
        async with tenant_tx(t) as conn:
            await persist.delete_results(conn, rid)
            await persist.insert_pd(conn, rid, t, pd_output)
            preview = intermediates.get("preview")
            if preview is not None:
                await persist.persist_pd_observation(conn, run_id=rid, tenant_id=t, preview=preview)
            await persist.insert_lgd(conn, rid, t, lgd_output, prepared.parameters)
            await persist.insert_ead(conn, rid, t, ecl.rows)
            await persist.insert_summaries(conn, rid, t, ecl.loan_summary)
            await persist.insert_exceptions(conn, rid, t, ecl.exceptions)
            await stage_update(
                conn,
                rid,
                "reconcile",
                {"status": "complete", "started_at": s5, "finished_at": f5, "elapsed_ms": _elapsed(s5, f5)},
                status="needs_review",
                reporting_date=reporting_date,
                reconciliation=reconciliation,
                total_ecl=total_ecl,
                total_outstanding=total_outstanding,
                coverage_ratio=coverage_ratio,
                run_warnings=run_warnings or None,
                engine_version=ENGINE_VERSION,
                input_hashes=hashes,
                # Setup "Used in last run": collateral value per type in this run's included loans.
                settings={"collateralUsed": {t: float(prepared.collateral[t].fillna(0).sum()) for t in prepared.collateral_types if t in prepared.collateral.columns}},
                finished_at=datetime.now(UTC),
            )
            await outbox_add(conn, "ecl.workbooks", {"tenantId": t, "runId": rid}, tenant_id=t)
            # notify_run_completed + audit RUN_COMPLETED of the original: Nest's notify.dispatch delivers and audits.
            await outbox_add(
                conn,
                "notify.dispatch",
                {
                    "tenantId": t,
                    "event": "ecl.run.computed",
                    "data": {"runId": rid, "runName": run["name"], "userId": run["created_by_user_id"],
                             "requestedBy": payload.requestedBy, "totalEcl": str(total_ecl)},
                },
                tenant_id=t,
            )
        del inputs, ecl
        gc.collect()
    except Exception as exc:
        log.error("compute_stage_failed", run_id=rid, stage=active, exc_info=exc)
        await _mark_failed(t, run, active, exc)
        if isinstance(exc, UserFacingError):
            return {"status": "failed", "totalEcl": None, "loans": 0, "failureStage": active}
        raise  # a crash: kept in the failed set (retry is off for compute)
    await publish(t, "ecl.run.computed", {"runId": rid, "totalEcl": str(total_ecl)}, user_id=run["created_by_user_id"])
    log.info("run_complete", run_id=rid, total_ecl=str(total_ecl), loans=loans)
    return {"status": "needs_review", "totalEcl": format(total_ecl, "f"), "loans": loans, "failureStage": None}
