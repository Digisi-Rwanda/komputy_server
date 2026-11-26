"""Job ecl.bundle: zip of a run's output workbooks or of its latest inputs, to S3 + a `files` row.

Port of komputy_server results/service.build_workbooks_bundle and runs/service.build_inputs_bundle.
"""

from __future__ import annotations

import io
import zipfile
from typing import Any

from sqlalchemy import select

from komputy_workers.contracts import EclBundlePayload
from komputy_workers.ecl import common
from komputy_workers.ecl.common import EclError
from komputy_workers.ecl.domain.ecl_workbooks import LOAN_DETAIL_FILENAME, PORTFOLIO_FILENAME
from komputy_workers.runtime.db import table, tenant_tx
from komputy_workers.runtime.events import publish
from komputy_workers.runtime.registry import JobContext, job
from komputy_workers.runtime.storage import get_bytes

ZIP = "application/zip"
# results/service.ARTIFACT_FILENAMES
ARTIFACT_FILENAMES = {
    "PD_CALCS": "PD Calcs.xlsx",
    "LGD": "LGD.xlsx",
    "RUNDOWN": "Contractual Rundown.xlsx",
    "ECL_SUMMARY": "ECL Summary.xlsx",
    "LOAN_DETAIL": LOAN_DETAIL_FILENAME,
    "PORTFOLIO_SUMMARY": PORTFOLIO_FILENAME,
}


async def _members(tenant_id: str, run_id: str, kind: str) -> tuple[list[tuple[str, str]], str]:
    async with tenant_tx(tenant_id) as conn:
        await common.get_run(conn, tenant_id, run_id)
        if kind == "workbooks":
            art = table("ecl_output_artifacts")
            rows = (
                await conn.execute(
                    select(art).where(art.c.run_id == run_id, art.c.tenant_id == tenant_id).order_by(art.c.created_at)
                )
            ).mappings().all()
            if not rows:
                raise EclError("ARTIFACT_NOT_FOUND", "This run has no output workbooks.", 404)
            names = [(ARTIFACT_FILENAMES.get(r["kind"], f"{r['kind']}.xlsx"), r["storage_path"]) for r in rows]
            return names, f"ECL_{run_id}_PD_LGD_EAD_workbooks.zip"
        latest: dict[str, Any] = {}
        for u in await common.uploads(conn, run_id):  # created_at order: the last one per kind wins
            latest[u["kind"].upper()] = u
        if not latest:
            raise EclError("RESOURCE_NOT_FOUND", "This run has no input files.", 404)
        # Prefixed with the kind so two inputs sharing a filename don't collide.
        names = [(f"{k}_{u['original_filename']}", u["storage_path"]) for k, u in sorted(latest.items())]
        return names, f"ECL_{run_id}_inputs.zip"


@job("ecl.bundle")
async def bundle(payload: EclBundlePayload, ctx: JobContext) -> dict[str, Any]:
    t, rid = payload.tenantId, payload.runId
    members, filename = await _members(t, rid, payload.kind)
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, key in members:
            archive.writestr(name, await get_bytes(key))
    stored = await common.put_output(buf.getvalue(), t, "ecl-bundle", filename, ZIP)
    async with tenant_tx(t) as conn:
        fid = await common.add_file_row(conn, t, "ecl-bundle", filename, ZIP, stored, payload.requestedBy)
    await publish(t, "ecl.bundle.ready", {"runId": rid, "fileId": fid, "kind": payload.kind}, user_id=payload.requestedBy)
    return {"fileId": fid, "filename": filename}
