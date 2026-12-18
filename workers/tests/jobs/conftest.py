"""Job tests against a test Postgres (Drizzle migrations applied by the API) and MinIO.

Handlers are called directly with a JobContext (no BullMQ); the outbox and realtime side effects are asserted from
the tables. Ported from komputy_server tests/integration/conftest.py.
"""

from __future__ import annotations

import hashlib
from pathlib import Path
from typing import Any

import pytest
from sqlalchemy import text
from ulid import ULID

from komputy_workers.runtime.db import engine
from komputy_workers.runtime.registry import JobContext
from komputy_workers.runtime.storage import put_bytes

WB = Path(__file__).parent.parent / "fixtures" / "workbooks"
XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"


def new_id() -> str:
    return str(ULID())


def ctx(name: str, tenant_id: str, run_id: str | None) -> JobContext:
    return JobContext(id=f"test-{new_id()}", name=name, attempt=1, tenant_id=tenant_id, run_id=run_id)


async def sql(q: str, **params: Any) -> list[Any]:
    # System connection (app.system): fixtures and assertions see every row.
    async with engine.begin() as conn:
        await conn.execute(text("select set_config('app.system', 'on', true)"))
        res = await conn.execute(text(q), params)
        return list(res.mappings().all()) if res.returns_rows else []


class Workspace:
    def __init__(self, tid: str, uid: str) -> None:
        self.tid, self.uid = tid, uid

    async def run(self, name: str = "IT run", **values: Any) -> str:
        rid = new_id()
        await sql(
            "INSERT INTO ecl_runs (id, tenant_id, created_by_user_id, name, reporting_period, status)"
            " VALUES (:i, :t, :u, :n, :p, cast(:s as ecl_run_status))",
            i=rid,
            t=self.tid,
            u=self.uid,
            n=name,
            p=values.get("reporting_period", "Mar 2025"),
            s=values.get("status", "draft"),
        )
        return rid

    async def upload(self, rid: str, kind: str, filename: str) -> str:
        content = (WB / filename).read_bytes()
        key = f"t/{self.tid}/ecl-inputs/{new_id()}/{filename}"
        await put_bytes(key, content, XLSX)
        uid = new_id()
        await sql(
            "INSERT INTO ecl_run_uploads (id, run_id, tenant_id, kind, original_filename, sha256, storage_path,"
            " file_size_bytes) VALUES (:i, :r, :t, :k, :f, :h, :p, :s)",
            i=uid,
            r=rid,
            t=self.tid,
            k=kind,
            f=filename,
            h=hashlib.sha256(content).hexdigest(),
            p=key,
            s=len(content),
        )
        return uid

    async def validation_job(self, rid: str, scope: str) -> str:
        jid = new_id()
        await sql(
            "INSERT INTO ecl_validation_jobs (id, tenant_id, run_id, scope, status) VALUES (:i, :t, :r, :s, 'queued')",
            i=jid,
            t=self.tid,
            r=rid,
            s=scope,
        )
        return jid

    async def collateral_types(self) -> None:
        """Every type the fixture LGD file uses, at the service defaults (percent, months)."""
        for name, haircut, months in (
            ("Real Estate", 15, 18),
            ("Motor Vehicle", 25, 6),
            ("Cash Deposit", 0, 0),
            ("Corporate Guarantee", 20, 12),
        ):
            await sql(
                "INSERT INTO ecl_collateral_types (id, tenant_id, name, haircut, time_to_realize, created_by_user_id)"
                " VALUES (:i, :t, :n, :h, :m, :u)",
                i=new_id(),
                t=self.tid,
                n=name,
                h=haircut,
                m=months,
                u=self.uid,
            )


@pytest.fixture
async def ws() -> Workspace:
    tid, uid = new_id(), new_id()
    await sql("INSERT INTO tenants (id, name, slug) VALUES (:i, :n, :s)", i=tid, n="ECL Bank", s=f"ecl-{tid.lower()}")
    await sql("INSERT INTO users (id, email, name) VALUES (:i, :e, 'Prep')", i=uid, e=f"prep.{tid[-6:]}@x.test")
    w = Workspace(tid, uid)
    await w.collateral_types()
    return w
