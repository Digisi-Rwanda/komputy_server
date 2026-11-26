"""Job ecl.sample_run: load the bundled sample workbooks (the engine's own test portfolio) into a sample run.

Port of komputy_server apps/runs/sample.py + service.upload_file/_register_upload. The API creates the run
("Sample run · Mar 2025", reporting period "Sample data", never counted towards quota) and enqueues this job; the
worker stores each workbook, records ecl_run_uploads (sha256, sheet and row counts) and leaves it ready to validate.
"""

from __future__ import annotations

import asyncio
import hashlib
from pathlib import Path
from typing import Any

from komputy_workers.contracts import EclSampleRunPayload
from komputy_workers.ecl import common
from komputy_workers.ecl.common import EclError
from komputy_workers.ecl.domain.workbook import read_workbook_sheets, sheets_row_count
from komputy_workers.runtime.db import table, tenant_tx
from komputy_workers.runtime.events import publish
from komputy_workers.runtime.registry import JobContext, job
from komputy_workers.runtime.storage import put_bytes

SAMPLES = Path(__file__).resolve().parent / "samples"
FILES = [
    ("PD", "PD_2025_Jan_Feb.xlsx"),
    ("PD", "PD_2025_Mar_Apr.xlsx"),
    ("LGD", "LGD_2025_03.xlsx"),
    ("EAD", "EAD_2025_03.xlsx"),
]


def _counts(content: bytes) -> tuple[int, int]:
    return sheets_row_count(read_workbook_sheets(content))


@job("ecl.sample_run")
async def sample_run(payload: EclSampleRunPayload, ctx: JobContext) -> dict[str, Any]:
    t, rid = payload.tenantId, payload.runId
    async with tenant_tx(t) as conn:
        run = await common.get_run(conn, t, rid)
        if run["status"] not in ("draft", "failed"):
            raise EclError("RUN_NOT_UPLOADABLE", "Files can only be uploaded to draft or failed runs.", 409)
        if await common.uploads(conn, rid):
            raise EclError("SAMPLE_ALREADY_LOADED", "This run already has input files.", 409)
    staged = []
    for kind, name in FILES:
        content = (SAMPLES / name).read_bytes()
        sheet_count, row_count = await asyncio.to_thread(_counts, content)
        key = f"t/{t}/ecl-inputs/{common.new_id()}/{name}"
        await put_bytes(key, content, common.XLSX)
        staged.append((kind, name, key, content, sheet_count, row_count))
    ids: list[str] = []
    async with tenant_tx(t) as conn:
        u, files = table("ecl_run_uploads"), table("files")
        for kind, name, key, content, sheet_count, row_count in staged:
            sha = hashlib.sha256(content).hexdigest()
            await conn.execute(
                files.insert().values(
                    id=common.new_id(), tenant_id=t, purpose="ecl-inputs", key=key, filename=name,
                    content_type=common.XLSX, size=len(content), sha256=sha, status="uploaded",
                    created_by=payload.requestedBy,
                )
            )
            uid = common.new_id()
            await conn.execute(
                u.insert().values(
                    id=uid, run_id=rid, tenant_id=t, kind=kind, original_filename=name, sha256=sha,
                    storage_path=key, file_size_bytes=len(content), sheet_count=sheet_count, row_count=row_count,
                )
            )
            ids.append(uid)
    await publish(t, "ecl.run.uploads_ready", {"runId": rid, "uploadIds": ids}, user_id=payload.requestedBy)
    return {"uploadIds": ids}
