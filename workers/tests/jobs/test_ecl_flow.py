"""End to end ECL jobs on Postgres + MinIO, ported from komputy_server tests/integration/test_engine_flow.py:
upload -> validate pd/lgd/ead -> compute -> workbooks -> every report -> bundles; sample run; failure path."""

from __future__ import annotations

import pytest

from komputy_workers.contracts import (
    EclBundlePayload,
    EclComputePayload,
    EclPdPreviewPayload,
    EclReportPayload,
    EclSampleRunPayload,
    EclValidatePayload,
    EclWorkbooksPayload,
)
from komputy_workers.ecl.bundle import bundle
from komputy_workers.ecl.compute import compute
from komputy_workers.ecl.preview import pd_preview
from komputy_workers.ecl.reports import report
from komputy_workers.ecl.sample import sample_run
from komputy_workers.ecl.validate import validate
from komputy_workers.ecl.workbooks import workbooks
from komputy_workers.runtime.storage import get_bytes
from tests.jobs.conftest import Workspace, ctx, sql

pytestmark = pytest.mark.integration


async def _validate(ws: Workspace, rid: str, scope: str) -> dict:
    jid = await ws.validation_job(rid, scope)
    p = EclValidatePayload(tenantId=ws.tid, runId=rid, jobId=jid, scope=scope, requestedBy=ws.uid)  # type: ignore[arg-type]
    out = await validate(p, ctx("ecl.validate", ws.tid, rid))
    job = (await sql("SELECT status, result, error FROM ecl_validation_jobs WHERE id = :j", j=jid))[0]
    assert out["status"] == job["status"] == "complete", job["error"]
    return job["result"]


async def _loaded_run(ws: Workspace) -> str:
    rid = await ws.run()
    await ws.upload(rid, "PD", "PD_2025_Jan_Feb.xlsx")
    await ws.upload(rid, "PD", "PD_2025_Mar_Apr.xlsx")
    await ws.upload(rid, "LGD", "LGD_2025_03.xlsx")
    await ws.upload(rid, "EAD", "EAD_2025_03.xlsx")
    return rid


async def test_full_ecl_run(ws: Workspace) -> None:
    rid = await _loaded_run(ws)
    for scope in ("pd", "lgd", "ead"):
        result = await _validate(ws, rid, scope)
        assert result["status"] != "blocking", result["criteria"]
    statuses = {
        r["validation_status"]
        for r in await sql("SELECT validation_status FROM ecl_run_uploads WHERE run_id = :r", r=rid)
    }
    assert statuses <= {"ok", "warn"}
    segs = await sql("SELECT name FROM ecl_segments WHERE tenant_id = :t", t=ws.tid)
    assert segs, "PD validation provisions the segments it sees"

    assert (
        await pd_preview(
            EclPdPreviewPayload(tenantId=ws.tid, runId=rid, requestedBy=ws.uid), ctx("ecl.pd_preview", ws.tid, rid)
        )
    )["segments"] > 0

    await sql("UPDATE ecl_runs SET status = 'queued' WHERE id = :r", r=rid)
    out = await compute(
        EclComputePayload(tenantId=ws.tid, runId=rid, requestedBy=ws.uid, engineVersion="v1.3.0"),
        ctx("ecl.compute", ws.tid, rid),
    )
    assert out["status"] == "needs_review" and out["loans"] > 0, out
    run = (await sql("SELECT * FROM ecl_runs WHERE id = :r", r=rid))[0]
    assert run["status"] == "needs_review" and run["engine_version"] == "v1.3.0"
    assert all(
        run["engine_progress"][s]["status"] == "complete" for s in ("prepare", "pd", "lgd", "ead", "ecl", "reconcile")
    )
    assert len(run["input_hashes"]["uploads"]) == 4 and run["reconciliation"]
    total = (await sql("SELECT sum(total_ecl) AS s, count(*) AS n FROM ecl_loan_summaries WHERE run_id = :r", r=rid))[0]
    assert total["n"] == out["loans"] and abs(float(total["s"]) - float(run["total_ecl"])) < 0.01
    for t in ("ecl_pd_results", "ecl_lgd_results", "ecl_ead_results", "ecl_pd_observation_snapshots"):
        assert (await sql(f"SELECT count(*) AS n FROM {t} WHERE run_id = :r", r=rid))[0]["n"] > 0, t
    outbox = {r["type"] for r in await sql("SELECT type FROM outbox WHERE tenant_id = :t", t=ws.tid)}
    assert {"ecl.workbooks", "notify.dispatch"} <= outbox

    arts = (await workbooks(EclWorkbooksPayload(tenantId=ws.tid, runId=rid), ctx("ecl.workbooks", ws.tid, rid)))[
        "artifactIds"
    ]
    assert len(arts) == 3
    kinds = {r["kind"] for r in await sql("SELECT kind FROM ecl_output_artifacts WHERE run_id = :r", r=rid)}
    assert kinds == {"PD_CALCS", "LOAN_DETAIL", "PORTFOLIO_SUMMARY"}

    async def _report(kind: str, fmt: str = "xlsx", compare: str | None = None) -> bytes:
        p = EclReportPayload(
            tenantId=ws.tid, runId=rid, reportKind=kind, format=fmt, compareRunId=compare, requestedBy=ws.uid
        )  # type: ignore[arg-type]
        fid = (await report(p, ctx("ecl.report", ws.tid, rid)))["fileId"]
        key = (await sql("SELECT key FROM files WHERE id = :f", f=fid))[0]["key"]
        return await get_bytes(key)

    for kind in ("stage", "coverage", "exceptions", "recon", "board", "pd_calcs", "ecl_preview"):
        assert (await _report(kind))[:2] == b"PK", kind
    assert b"Opening" in await _report("rollforward", "csv", rid)

    for kind in ("workbooks", "inputs"):
        p = EclBundlePayload(tenantId=ws.tid, runId=rid, kind=kind, requestedBy=ws.uid)  # type: ignore[arg-type]
        assert (await bundle(p, ctx("ecl.bundle", ws.tid, rid)))["filename"].endswith(".zip")


async def test_compute_failure_records_stage(ws: Workspace) -> None:
    rid = await ws.run(status="queued")
    await ws.upload(rid, "PD", "PD_2025_Jan_Feb.xlsx")  # no LGD / EAD
    out = await compute(
        EclComputePayload(tenantId=ws.tid, runId=rid, requestedBy=ws.uid, engineVersion="v1.3.0"),
        ctx("ecl.compute", ws.tid, rid),
    )
    assert out["status"] == "failed" and out["failureStage"] == "prepare"
    run = (await sql("SELECT status, failure_stage, failure_ref FROM ecl_runs WHERE id = :r", r=rid))[0]
    assert run["status"] == "failed" and run["failure_stage"] == "prepare" and run["failure_ref"]


async def test_validation_without_uploads_is_a_job_error(ws: Workspace) -> None:
    rid = await ws.run()
    jid = await ws.validation_job(rid, "pd")
    p = EclValidatePayload(tenantId=ws.tid, runId=rid, jobId=jid, scope="pd", requestedBy=ws.uid)
    assert (await validate(p, ctx("ecl.validate", ws.tid, rid)))["status"] == "error"
    job = (await sql("SELECT error FROM ecl_validation_jobs WHERE id = :j", j=jid))[0]
    assert job["error"]["code"] == "NO_PD_UPLOADS"


async def test_sample_run_is_ready_to_validate(ws: Workspace) -> None:
    rid = await ws.run(name="Sample run · Mar 2025", reporting_period="Sample data")
    out = await sample_run(
        EclSampleRunPayload(tenantId=ws.tid, runId=rid, requestedBy=ws.uid), ctx("ecl.sample_run", ws.tid, rid)
    )
    assert len(out["uploadIds"]) == 4
    kinds = sorted(r["kind"] for r in await sql("SELECT kind FROM ecl_run_uploads WHERE run_id = :r", r=rid))
    assert kinds == ["EAD", "LGD", "PD", "PD"]
    assert (await _validate(ws, rid, "pd"))["status"] != "blocking"


async def test_tenant_isolation(ws: Workspace) -> None:
    rid = await _loaded_run(ws)
    other = "01OTHERTENANT0000000000000"
    jid = await ws.validation_job(rid, "pd")
    p = EclValidatePayload(tenantId=other, runId=rid, jobId=jid, scope="pd", requestedBy=None)
    # RLS hides the run (and the job row) from another tenant: nothing is validated.
    out = await validate(p, ctx("ecl.validate", other, rid))
    assert out["status"] == "error"
