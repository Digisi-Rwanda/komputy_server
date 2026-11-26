"""Job ecl.pd_preview: the observed PD preview (transition matrices + term structure) for the Review step.

Port of komputy_server apps/results/pd_observation.rebuild_pd_observation: same compute_pd path as validation, from
the stored PD workbooks (combine flag applied), upserted into ecl_pd_observation_snapshots for the API to read.
"""

from __future__ import annotations

import asyncio
from typing import Any

from komputy_workers.contracts import EclPdPreviewPayload
from komputy_workers.ecl import common, persist
from komputy_workers.ecl.common import EclError
from komputy_workers.ecl.domain.pd_engine import compute_pd
from komputy_workers.ecl.domain.validators.pd_criteria import classify_sheets, combine_pd_sheets, strip_provenance
from komputy_workers.ecl.validate import load_pd_sources, preview_out
from komputy_workers.kernel.enums import UploadKind
from komputy_workers.runtime.db import tenant_tx
from komputy_workers.runtime.events import publish
from komputy_workers.runtime.registry import JobContext, job


def _build(sources: list[Any]) -> Any:
    data_sheets, _malformed, _skipped = classify_sheets(sources)
    if not data_sheets:
        return None
    _output, _cure, intermediates = compute_pd(strip_provenance(combine_pd_sheets(data_sheets)))
    return intermediates.get("preview")


@job("ecl.pd_preview")
async def pd_preview(payload: EclPdPreviewPayload, ctx: JobContext) -> dict[str, Any]:
    t, rid = payload.tenantId, payload.runId
    async with tenant_tx(t) as conn:
        run = await common.get_run(conn, t, rid)
        rows = await common.uploads(conn, rid, UploadKind.PD.value)
    if not rows:
        raise EclError("NO_PD_UPLOADS", "Upload at least one PD file before previewing PD.", 400)
    sources = await load_pd_sources(common.pd_uploads_for_compute(run, rows))
    preview = await asyncio.to_thread(_build, sources)
    if preview is None:
        raise EclError("PD_PREVIEW_UNAVAILABLE", "The PD files hold no PD data sheet to preview.", 422)
    out = preview_out(preview)
    async with tenant_tx(t) as conn:
        await persist.upsert_pd_observation(
            conn, run_id=rid, tenant_id=t, engine_version=preview.engine_version, payload=out.model_dump()
        )
    await publish(t, "ecl.run.pd_preview_ready", {"runId": rid}, user_id=payload.requestedBy)
    return {"segments": len(out.segments)}
