"""Job ecl.workbooks: PD Calcs, Loan Detail and Portfolio Summary workbooks to S3 + ecl_output_artifacts.

Port of komputy_server apps/runs/jobs.py _workbooks_main: rebuilds exactly what compute stored (deterministic) rather
than passing large objects between jobs. A failure leaves the run's results standing; only downloads are missing.
"""

from __future__ import annotations

import asyncio
import gc
from typing import Any

import structlog
from sqlalchemy import select

from komputy_workers.contracts import EclWorkbooksPayload
from komputy_workers.ecl import common
from komputy_workers.ecl.compute import _iso_now, compute_ecl, input_hashes, stage_update
from komputy_workers.ecl.domain import ENGINE_VERSION
from komputy_workers.ecl.domain.ecl_workbooks import (
    LOAN_DETAIL_FILENAME,
    PORTFOLIO_FILENAME,
    build_loan_detail_workbook,
    build_portfolio_workbook,
)
from komputy_workers.ecl.domain.excel_writer import _build_pd_calcs_workbook
from komputy_workers.kernel.enums import OutputArtifactKind
from komputy_workers.runtime.db import table, tenant_tx
from komputy_workers.runtime.events import publish
from komputy_workers.runtime.registry import JobContext, job

log = structlog.get_logger("ecl.workbooks")
PD_CALCS_FILENAME = "PD Calcs.xlsx"
KINDS = {
    PD_CALCS_FILENAME: OutputArtifactKind.PD_CALCS.value,
    LOAN_DETAIL_FILENAME: OutputArtifactKind.LOAN_DETAIL.value,
    PORTFOLIO_FILENAME: OutputArtifactKind.PORTFOLIO_SUMMARY.value,
}


def _input(dataset: str, uploads: list[Any], rows: int) -> dict[str, Any]:
    return {
        "dataset": dataset,
        "file": ", ".join(u["original_filename"] for u in uploads),
        "modified": max(u["created_at"] for u in uploads).strftime("%Y-%m-%d %H:%M UTC"),
        "rows": rows,
    }


@job("ecl.workbooks")
async def workbooks(payload: EclWorkbooksPayload, ctx: JobContext) -> dict[str, Any]:
    t, rid = payload.tenantId, payload.runId
    async with tenant_tx(t) as conn:
        run = await common.get_run(conn, t, rid)
        users = table("users")
        run_by = await conn.scalar(select(users.c.email).where(users.c.id == run["created_by_user_id"]))
    if run["status"] not in common.COMPUTED:
        log.info("workbooks_skipped_run_not_complete", run_id=rid, status=run["status"])
        return {"artifactIds": []}
    started = _iso_now()
    async with tenant_tx(t) as conn:
        await stage_update(conn, rid, "workbooks", {"status": "running", "started_at": started})
    try:
        inputs = await compute_ecl(t, run)
        ecl, prepared = inputs["ecl"], inputs["prepared"]
        engine_version = run["engine_version"] or ENGINE_VERSION
        finished = run["finished_at"].isoformat() if run["finished_at"] else started
        meta = {
            "run_at": finished,
            "run_by": run_by or run["created_by_user_id"],
            "run_id": rid,
            "engine_version": engine_version,
            "inputs": [
                _input("Exposure Dataset (EAD)", inputs["ead_uploads"], prepared.exposure_rows_in),
                _input(
                    "Collateral Dataset (LGD)",
                    inputs["lgd_uploads"],
                    sum(u["row_count"] or 0 for u in inputs["lgd_uploads"]),
                ),
                {
                    "dataset": "Collateral Parameters",
                    "file": "Workspace collateral types",
                    "modified": "current settings",
                    "rows": len(inputs["collateral_config"]),
                },
                _input("PD Dataset (from PD files)", inputs["pd_uploads"], len(inputs["pd_output"])),
            ],
        }
        async with tenant_tx(t) as conn:
            hashes = input_hashes(await common.uploads(conn, rid))["joined"]
        run_meta = {
            "run_id": rid,
            "tenant_id": t,
            "timestamp_utc": finished,
            "engine_version": engine_version,
            "input_hashes": hashes,
        }
        pd_data = {"pd_df": inputs["pd_output"], "cure_rates": inputs["cure_rates"], "intermediates": inputs["intermediates"]}
        books = {
            PD_CALCS_FILENAME: await asyncio.to_thread(_build_pd_calcs_workbook, run_meta, pd_data),
            LOAN_DETAIL_FILENAME: await asyncio.to_thread(build_loan_detail_workbook, ecl, meta),
            PORTFOLIO_FILENAME: await asyncio.to_thread(build_portfolio_workbook, ecl, meta),
        }
        del inputs, ecl
        gc.collect()
        stored = {name: await common.put_output(content, t, "ecl-outputs", name, common.XLSX) for name, content in books.items()}
        ids: list[str] = []
        async with tenant_tx(t) as conn:
            art = table("ecl_output_artifacts")
            await conn.execute(art.delete().where(art.c.run_id == rid))
            for name, s in stored.items():
                aid = common.new_id()
                await conn.execute(
                    art.insert().values(
                        id=aid, run_id=rid, tenant_id=t, kind=KINDS[name], storage_path=s["key"],
                        sha256=s["sha256"], file_size_bytes=s["size"],
                    )
                )
                ids.append(aid)
            await stage_update(conn, rid, "workbooks", {"status": "complete", "started_at": started, "finished_at": _iso_now()})
        await publish(t, "ecl.run.workbooks_ready", {"runId": rid})
        log.info("workbooks_uploaded", run_id=rid, sizes={k: len(v) for k, v in books.items()})
        return {"artifactIds": ids}
    except Exception as exc:
        log.error("workbooks_failed", run_id=rid, exc_info=exc)
        async with tenant_tx(t) as conn:
            await stage_update(
                conn, rid, "workbooks",
                {"status": "error", "started_at": started, "finished_at": _iso_now(), "message": str(exc)[:300]},
            )
        raise
