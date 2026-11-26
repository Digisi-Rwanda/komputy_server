"""Shared ECL job plumbing: run/upload loading, S3 reads, workspace settings, output files.

Ported from komputy_server apps/runs/{service,jobs,ecl_validation,pd_validation}.py helpers, on SQLAlchemy Core
over the Drizzle tables (ecl_runs, ecl_run_uploads, ecl_segments, ecl_collateral_types, ecl_thresholds, files).
"""

from __future__ import annotations

import asyncio
import hashlib
import re
from collections.abc import Callable
from decimal import Decimal
from typing import Any

import pandas as pd
from sqlalchemy import RowMapping, select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.ext.asyncio import AsyncConnection
from ulid import ULID

from komputy_workers.ecl.domain.validators.pd_criteria import PdThresholds
from komputy_workers.ecl.domain.workbook import frames_from_workbooks
from komputy_workers.runtime.db import table
from komputy_workers.runtime.errors import UserFacingError
from komputy_workers.runtime.storage import get_bytes, put_bytes

XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
# Statuses of a run whose results are stored (the original's single "complete" plus the review states).
COMPUTED = ("complete", "needs_review", "returned", "signed_off")


class EclError(UserFacingError):
    """ECLException(code, detail, status) of the original; status is kept for the job/validation payloads."""

    def __init__(self, code: str, message: str, status: int = 400) -> None:
        super().__init__(code, message)
        self.status = status


def new_id() -> str:
    return str(ULID())


async def get_run(conn: AsyncConnection, tenant_id: str, run_id: str) -> RowMapping:
    runs = table("ecl_runs")
    row = (
        (
            await conn.execute(
                select(runs).where(runs.c.id == run_id, runs.c.tenant_id == tenant_id, runs.c.deleted_at.is_(None))
            )
        )
        .mappings()
        .first()
    )
    if row is None:
        raise EclError("RESOURCE_NOT_FOUND", "Run not found.", 404)
    return row


async def uploads(conn: AsyncConnection, run_id: str, kind: str | None = None) -> list[RowMapping]:
    """Uploads in created_at order (decides PD dedup order, so it is part of the contract)."""
    u = table("ecl_run_uploads")
    q = select(u).where(u.c.run_id == run_id)
    if kind is not None:
        q = q.where(u.c.kind == kind)
    return list((await conn.execute(q.order_by(u.c.created_at.asc()))).mappings().all())


async def download(rows: list[RowMapping]) -> list[bytes]:
    return [await get_bytes(r["storage_path"]) for r in rows]


async def frame(rows: list[RowMapping], keep: Callable[[pd.DataFrame], bool] | None) -> pd.DataFrame:
    """ecl_validation._frame: concatenated kept sheets, UNREADABLE_WORKBOOK on a bad file."""
    if not rows:
        return pd.DataFrame()
    try:
        files = await download(rows)
        return await asyncio.to_thread(frames_from_workbooks, files, keep)
    except Exception as exc:
        raise EclError("UNREADABLE_WORKBOOK", f"Could not read {rows[0]['original_filename']}: {exc}", 400) from exc


def pd_uploads_for_compute(run: RowMapping, rows: list[RowMapping]) -> list[RowMapping]:
    return rows if run["combine_pd_files"] else rows[:1]


async def collateral_parameters(conn: AsyncConnection, tenant_id: str) -> list[dict[str, Any]]:
    """Workspace collateral types in spec units: haircut as a fraction, time in years."""
    ct = table("ecl_collateral_types")
    rows = (
        await conn.execute(select(ct).where(ct.c.tenant_id == tenant_id, ct.c.deleted_at.is_(None), ct.c.is_active.is_(True)))
    ).mappings()
    # Stored as a percentage and in months (the admin form's units).
    return [
        {"name": r["name"], "haircut": float(r["haircut"]) / 100.0, "time_to_realize": r["time_to_realize"] / 12.0}
        for r in rows
    ]


async def allowed_segments(conn: AsyncConnection, tenant_id: str) -> set[str]:
    s = table("ecl_segments")
    rows = await conn.execute(select(s.c.name).where(s.c.tenant_id == tenant_id, s.c.deleted_at.is_(None)))
    return {r[0] for r in rows}


def _segment_code(name: str) -> str:
    return re.sub(r"[^A-Z0-9_]", "_", name.strip().upper())[:20]


async def auto_provision_segments(conn: AsyncConnection, tenant_id: str, user_id: str, names: set[str]) -> None:
    s = table("ecl_segments")
    # Including soft-deleted rows, as the original, so the (tenant, name) index never trips.
    existing = {
        r[0] for r in await conn.execute(select(s.c.name).where(s.c.tenant_id == tenant_id, s.c.name.in_(names)))
    }
    new = sorted(names - existing)
    if not new:
        return
    # A concurrent validation may insert these first; either way they exist afterwards.
    await conn.execute(
        pg_insert(s)
        .values(
            [
                {"id": new_id(), "tenant_id": tenant_id, "name": n.strip(), "code": _segment_code(n),
                 "created_by_user_id": user_id}
                for n in new
            ]
        )
        .on_conflict_do_nothing()
    )


async def resolve_pd_thresholds(conn: AsyncConnection, tenant_id: str) -> PdThresholds:
    """This tenant's thresholds, provisioning platform defaults on first use."""
    t = table("ecl_thresholds")
    row = (
        (await conn.execute(select(t).where(t.c.tenant_id == tenant_id, t.c.deleted_at.is_(None))))
        .mappings()
        .first()
    )
    d = PdThresholds()
    if row is None:
        await conn.execute(
            pg_insert(t)
            .values(
                id=new_id(),
                tenant_id=tenant_id,
                max_month_gap=d.max_month_gap,
                min_transitions=d.min_transitions,
                stage3_share_min=Decimal(str(d.stage3_share_min)),
                stage3_share_max=Decimal(str(d.stage3_share_max)),
                cure_rate_min=Decimal(str(d.cure_rate_min)),
                cure_rate_max=Decimal(str(d.cure_rate_max)),
                offbooks_abs_band=Decimal(str(d.offbooks_abs_band)),
            )
            .on_conflict_do_nothing()
        )
        return d
    return PdThresholds(
        max_month_gap=int(row["max_month_gap"]),
        min_transitions=int(row["min_transitions"]),
        stage3_share_min=float(row["stage3_share_min"]),
        stage3_share_max=float(row["stage3_share_max"]),
        cure_rate_min=float(row["cure_rate_min"]),
        cure_rate_max=float(row["cure_rate_max"]),
        offbooks_abs_band=float(row["offbooks_abs_band"]),
    )


def storage_key(tenant_id: str, purpose: str, filename: str) -> str:
    """Same shape as the API's StorageService.key: t/<tenant>/<purpose>/<ulid>/<name>."""
    safe = filename.replace("/", "_").replace("\\", "_")
    return f"t/{tenant_id}/{purpose}/{new_id()}/{safe}"


async def put_output(content: bytes, tenant_id: str, purpose: str, filename: str, content_type: str) -> dict[str, Any]:
    key = storage_key(tenant_id, purpose, filename)
    await put_bytes(key, content, content_type)
    return {"key": key, "sha256": hashlib.sha256(content).hexdigest(), "size": len(content)}


async def add_file_row(
    conn: AsyncConnection,
    tenant_id: str,
    purpose: str,
    filename: str,
    content_type: str,
    stored: dict[str, Any],
    created_by: str | None,
) -> str:
    fid = new_id()
    await conn.execute(
        table("files")
        .insert()
        .values(
            id=fid,
            tenant_id=tenant_id,
            purpose=purpose,
            key=stored["key"],
            filename=filename,
            content_type=content_type,
            size=stored["size"],
            sha256=stored["sha256"],
            status="uploaded",
            created_by=created_by,
        )
    )
    return fid
