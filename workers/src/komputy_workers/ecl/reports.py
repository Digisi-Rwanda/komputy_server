"""Job ecl.report: disclosure exports (R13/R14) and the two pre-compute exports, to S3 + a `files` row.

Port of komputy_server apps/runs/reports.py (stage, rollforward, coverage, exceptions, recon, board; xlsx or csv),
views.compare (migration + movement + segments), pd_validation.build_pd_export (`pd_calcs`) and
ecl_validation.build_ecl_preview_export (`ecl_preview`). Every report is a list of sheets (title, header, rows).
"""

from __future__ import annotations

import asyncio
import csv
import hashlib
import io
from datetime import UTC, datetime
from typing import Any

import structlog
import xlsxwriter
from sqlalchemy import RowMapping, func, select, text
from sqlalchemy.ext.asyncio import AsyncConnection

from komputy_workers.contracts import EclReportPayload
from komputy_workers.ecl import common
from komputy_workers.ecl.common import EclError
from komputy_workers.ecl.domain import ENGINE_VERSION
from komputy_workers.ecl.domain.ecl_workbooks import LOAN_DETAIL_FILENAME, build_loan_detail_workbook
from komputy_workers.ecl.domain.excel_writer import _build_pd_calcs_workbook
from komputy_workers.ecl.domain.pd_engine import compute_pd, is_pd_data_sheet
from komputy_workers.ecl.domain.workbook import frames_from_workbooks
from komputy_workers.kernel.enums import UploadKind
from komputy_workers.runtime.db import table, tenant_tx
from komputy_workers.runtime.events import publish
from komputy_workers.runtime.registry import JobContext, job

log = structlog.get_logger("ecl.reports")
Sheet = tuple[str, list[str], list[list[Any]]]
KINDS = {"stage", "rollforward", "coverage", "exceptions", "recon", "board"}
STAGE_NO = {"Stage 1": 1, "Stage 2": 2, "Stage 3": 3, "1": 1, "2": 2, "3": 3}
CSV = "text/csv; charset=utf-8"


def _safe(v: Any) -> Any:
    """Formula-injection guard for text cells opened in Excel."""
    return f"'{v}" if isinstance(v, str) and v[:1] in ("=", "+", "-", "@") else v


async def compare(conn: AsyncConnection, tenant_id: str, a: str, b: str) -> dict[str, Any]:
    """Run A -> run B, loan by loan: opening + new - derecognised + transfers + remeasurement = closing."""
    runs = table("ecl_runs")
    for rid in (a, b):
        if not await conn.scalar(select(func.count()).select_from(runs).where(runs.c.id == rid, runs.c.tenant_id == tenant_id)):
            raise EclError("RUN_NOT_FOUND", "Run not found.", 404)
    rows = (
        await conn.execute(
            text("""
        WITH x AS (SELECT loan_id, segment, stage, total_ecl FROM ecl_loan_summaries WHERE run_id = :a AND tenant_id = :t),
             y AS (SELECT loan_id, segment, stage, total_ecl FROM ecl_loan_summaries WHERE run_id = :b AND tenant_id = :t)
        SELECT x.stage AS sa, y.stage AS sb, coalesce(y.segment, x.segment) AS seg,
               count(*) AS n, coalesce(sum(x.total_ecl), 0) AS ea, coalesce(sum(y.total_ecl), 0) AS eb
        FROM x FULL OUTER JOIN y ON x.loan_id = y.loan_id
        GROUP BY 1, 2, 3"""),
            {"a": a, "b": b, "t": tenant_id},
        )
    ).all()

    def st(v: Any) -> int | None:
        return STAGE_NO.get(str(v), 0) if v is not None else None

    mig = [[0, 0, 0] for _ in range(3)]
    opening = new = gone = transfer = remeasure = 0.0
    segs: dict[str, list[float]] = {}
    for sa, sb, seg, n, ea, eb in rows:
        ea, eb, i, j = float(ea), float(eb), st(sa), st(sb)
        opening += ea
        segs.setdefault(seg, [0.0, 0.0])
        segs[seg][0] += ea
        segs[seg][1] += eb
        if i is None:
            new += eb
        elif j is None:
            gone -= ea
        else:
            if 1 <= i <= 3 and 1 <= j <= 3:
                mig[i - 1][j - 1] += int(n)
            if i != j:
                transfer += eb - ea
            else:
                remeasure += eb - ea
    closing = opening + new + gone + transfer + remeasure
    return {
        "migration": mig,
        "movement": [
            {"label": "Opening", "value": opening, "kind": "total"},
            {"label": "New loans", "value": new},
            {"label": "Derecognised", "value": gone},
            {"label": "Stage transfers", "value": transfer},
            {"label": "Remeasurement", "value": remeasure},
            {"label": "Closing", "value": closing, "kind": "total"},
        ],
        "segments": [
            {"segment": k, "a": v[0], "b": v[1], "delta": (v[1] - v[0]) / v[0] if v[0] else 0.0}
            for k, v in sorted(segs.items(), key=lambda kv: -kv[1][1])
        ],
    }


def _stage_label(st: Any) -> str:
    return f"Stage {STAGE_NO.get(str(st), st)}"


async def sheets(conn: AsyncConnection, tenant_id: str, run: RowMapping, kind: str, compare_id: str | None) -> list[Sheet]:
    s = table("ecl_loan_summaries")
    by_stage = (
        await conn.execute(
            select(s.c.stage, func.count(), func.sum(s.c.outstanding), func.sum(s.c.total_ecl))
            .where(s.c.run_id == run["id"])
            .group_by(s.c.stage)
            .order_by(s.c.stage)
        )
    ).all()
    by_seg_stage = (
        await conn.execute(
            select(s.c.segment, s.c.stage, func.count(), func.sum(s.c.outstanding), func.sum(s.c.total_ecl))
            .where(s.c.run_id == run["id"])
            .group_by(s.c.segment, s.c.stage)
            .order_by(s.c.segment, s.c.stage)
        )
    ).all()
    if kind == "stage":
        rows = [[_stage_label(st), int(n), float(x), float(e), float(e) / float(x) if x else 0] for st, n, x, e in by_stage]
        out: list[Sheet] = [("Stage summary", ["Stage", "Loans", "Exposure", "ECL", "Coverage"], rows)]
        if compare_id:
            c = await compare(conn, tenant_id, compare_id, run["id"])
            out.append(
                (
                    "Stage migration",
                    ["From \\ To", "Stage 1", "Stage 2", "Stage 3"],
                    [[f"Stage {i + 1}", *r] for i, r in enumerate(c["migration"])],
                )
            )
        return out
    if kind == "rollforward":
        if not compare_id:
            raise EclError("COMPARE_REQUIRED", "Pick the run to roll forward from.", 400)
        c = await compare(conn, tenant_id, compare_id, run["id"])
        return [
            ("Roll forward", ["Movement", "Amount"], [[x["label"], x["value"]] for x in c["movement"]]),
            (
                "By segment",
                ["Segment", "Opening ECL", "Closing ECL", "Change %"],
                [[x["segment"], x["a"], x["b"], x["delta"]] for x in c["segments"]],
            ),
        ]
    if kind == "coverage":
        return [
            (
                "Coverage",
                ["Segment", "Stage", "Loans", "Exposure", "ECL", "Coverage"],
                [
                    [seg, _stage_label(st), int(n), float(x), float(e), float(e) / float(x) if x else 0]
                    for seg, st, n, x, e in by_seg_stage
                ],
            )
        ]
    if kind == "exceptions":
        ex = table("ecl_run_exceptions")
        rows = (await conn.execute(select(ex).where(ex.c.run_id == run["id"]).order_by(ex.c.seq))).mappings().all()
        return [
            (
                "Exceptions",
                ["#", "Category", "Dataset", "Loan ID", "Customer ID", "Field", "Value", "Issue", "Action"],
                [
                    [e["seq"], e["category"], e["dataset"], e["loan_id"], e["customer_id"], e["field"], e["value"], e["issue"], e["action"]]
                    for e in rows
                ],
            )
        ]
    if kind == "recon":
        recon = run["reconciliation"] or []
        return [
            (
                "Reconciliation",
                ["Check", "Expected", "Actual", "Difference", "Passed", "Detail"],
                [
                    [r.get("name"), r.get("expected"), r.get("actual"), r.get("difference"),
                     "Yes" if r.get("passed") else "No", r.get("detail")]
                    for r in recon
                ],
            ),
            (
                "Certificate",
                ["Field", "Value"],
                [
                    ["Run", run["name"]],
                    ["Run ID", run["id"]],
                    ["Engine", run["engine_version"]],
                    ["Reporting date", str(run["reporting_date"] or "")],
                    ["Checks passed", f"{sum(1 for r in recon if r.get('passed'))} of {len(recon)}"],
                    ["Signed off", str(run["signed_off_at"] or "Not signed off")],
                ],
            ),
        ]
    # board
    total, exp = float(run["total_ecl"] or 0), float(run["total_outstanding"] or 0)
    return [
        (
            "Summary",
            ["Measure", "Value"],
            [
                ["Run", run["name"]],
                ["Reporting date", str(run["reporting_date"] or "")],
                ["Currency", run["currency"]],
                ["Total exposure", exp],
                ["Total ECL", total],
                ["Coverage", total / exp if exp else 0],
                ["Signed off", str(run["signed_off_at"] or "Not signed off")],
            ],
        ),
        ("By stage", ["Stage", "Exposure", "ECL"], [[_stage_label(st), float(x), float(e)] for st, _, x, e in by_stage]),
    ]


def to_xlsx(sheet_list: list[Sheet], title: str) -> bytes:
    buf = io.BytesIO()
    wb = xlsxwriter.Workbook(buf, {"constant_memory": True, "in_memory": False})
    head = wb.add_format({"bold": True, "bg_color": "#F2F2F2", "border": 1})
    num = wb.add_format({"num_format": "#,##0.00;(#,##0.00)"})
    for name, header, rows in sheet_list:
        ws = wb.add_worksheet(name[:31])
        ws.write_row(0, 0, header, head)
        for i, r in enumerate(rows, start=1):
            for j, v in enumerate(r):
                ws.write(i, j, _safe(v), num if isinstance(v, float) else None)
        ws.set_column(0, len(header) - 1, 18)
    wb.set_properties({"title": title, "company": "Komputy"})
    wb.close()
    return buf.getvalue()


def to_csv(sheet_list: list[Sheet]) -> bytes:
    buf = io.StringIO()
    w = csv.writer(buf)
    for i, (name, header, rows) in enumerate(sheet_list):
        if i:
            w.writerow([])
        w.writerow([f"# {name}"])
        w.writerow(header)
        w.writerows([[_safe(v) for v in r] for r in rows])
    return buf.getvalue().encode("utf-8-sig")


async def pd_calcs_export(tenant_id: str, run_id: str) -> tuple[bytes, str]:
    """PD Calcs.xlsx from the PD uploads alone, matching the one a full run produces (build_pd_export)."""
    async with tenant_tx(tenant_id) as conn:
        run = await common.get_run(conn, tenant_id, run_id)
        rows = await common.uploads(conn, run_id, UploadKind.PD.value)
    if not rows:
        raise EclError("NO_PD_UPLOADS", "Upload at least one PD file before exporting PD.", 400)
    files = await common.download(common.pd_uploads_for_compute(run, rows))

    def _build() -> bytes:
        pd_input = frames_from_workbooks(files, keep_sheet=is_pd_data_sheet)
        pd_df, _cure, intermediates = compute_pd(pd_input)
        run_meta = {
            "run_id": run["id"],
            "tenant_id": run["tenant_id"],
            "timestamp_utc": datetime.now(UTC).isoformat(),
            "engine_version": run["engine_version"] or ENGINE_VERSION,
            "input_hashes": ",".join(hashlib.sha256(f).hexdigest()[:12] for f in files),
        }
        return _build_pd_calcs_workbook(run_meta, {"pd_df": pd_df, "intermediates": intermediates})

    return await asyncio.to_thread(_build), "PD Calcs.xlsx"


async def ecl_preview_export(tenant_id: str, run_id: str) -> tuple[bytes, str]:
    """Workbook 1 (Loan Detail) from the validation inputs, before compute (build_ecl_preview_export)."""
    from komputy_workers.ecl.validate import build_ead_validation

    outcome, ead_rows, run = await build_ead_validation(tenant_id, run_id)
    if outcome.run is None:
        raise EclError("EAD_BLOCKED", "Fix the blocking EAD checks before exporting.", 400)
    meta = {
        "run_at": datetime.now(UTC).strftime("%Y-%m-%d %H:%M UTC") + " (validation preview)",
        "run_by": "validation preview",
        "run_id": run["id"],
        "engine_version": ENGINE_VERSION,
        "inputs": [
            {
                "dataset": "Exposure Dataset (EAD)",
                "file": ", ".join(u["original_filename"] for u in ead_rows),
                "modified": max(u["created_at"] for u in ead_rows).strftime("%Y-%m-%d %H:%M UTC"),
                "rows": outcome.run.prepared.exposure_rows_in,
            }
        ],
    }
    content = await asyncio.to_thread(build_loan_detail_workbook, outcome.run, meta)
    return content, f"Preview - {LOAN_DETAIL_FILENAME}"


@job("ecl.report")
async def report(payload: EclReportPayload, ctx: JobContext) -> dict[str, Any]:
    t, rid, kind, fmt = payload.tenantId, payload.runId, payload.reportKind, payload.format
    if kind == "pd_calcs":
        body, filename = await pd_calcs_export(t, rid)
        content_type = common.XLSX
    elif kind == "ecl_preview":
        body, filename = await ecl_preview_export(t, rid)
        content_type = common.XLSX
    else:
        async with tenant_tx(t) as conn:
            run = await common.get_run(conn, t, rid)
            if run["status"] not in common.COMPUTED:
                raise EclError("RUN_NOT_COMPLETE", "Reports need a computed run.", 409)
            sheet_list = await sheets(conn, t, run, kind, payload.compareRunId)
        name = f"{run['name']} - {kind}".replace("/", "-")
        body = to_xlsx(sheet_list, name) if fmt == "xlsx" else to_csv(sheet_list)
        filename, content_type = f"{name}.{fmt}", (common.XLSX if fmt == "xlsx" else CSV)
    stored = await common.put_output(body, t, "ecl-report", filename, content_type)
    async with tenant_tx(t) as conn:
        fid = await common.add_file_row(conn, t, "ecl-report", filename, content_type, stored, payload.requestedBy)
    await publish(t, "ecl.report.ready", {"runId": rid, "fileId": fid, "kind": kind}, user_id=payload.requestedBy)
    log.info("report_built", run_id=rid, kind=kind, fmt=fmt, bytes=len(body))
    return {"fileId": fid, "filename": filename}
