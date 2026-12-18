"""SQLAlchemy Core over the Drizzle-owned schema. Python never migrates; it reflects."""

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from sqlalchemy import MetaData, Table, text
from sqlalchemy.ext.asyncio import AsyncConnection, create_async_engine

from komputy_workers.runtime.config import settings

engine = create_async_engine(settings.DATABASE_URL, pool_pre_ping=True, pool_size=settings.DB_POOL_MAX)
metadata = MetaData()


async def _reflect() -> None:
    if not metadata.tables:
        async with engine.connect() as conn:
            await conn.run_sync(metadata.reflect, schema=None)


async def load_schema() -> None:
    """Reflect the schema once. The job dispatcher calls this first: a handler may call table() before its first
    tenant_tx, and on a freshly started worker that used to fail with KeyError (e.g. generate_journals after a deploy)."""
    await _reflect()


def table(name: str) -> Table:
    """Reflected table; call inside tenant_tx (which loads the schema)."""
    return metadata.tables[name]


@asynccontextmanager
async def tenant_tx(tenant_id: str) -> AsyncIterator[AsyncConnection]:
    """One transaction with RLS scoped to tenant_id (set_config is transaction-local). An empty tenant_id sees nothing."""
    await _reflect()
    async with engine.begin() as conn:
        await conn.execute(text("select set_config('app.tenant_id', :t, true), set_config('app.system', 'off', true)"), {"t": tenant_id})
        yield conn


@asynccontextmanager
async def system_tx() -> AsyncIterator[AsyncConnection]:
    """Cross-tenant transaction (crons): app.system is what lets every row through RLS, and only here."""
    await _reflect()
    async with engine.begin() as conn:
        await conn.execute(text("select set_config('app.tenant_id', '', true), set_config('app.system', 'on', true)"))
        yield conn
