"""Realtime hints to Redis (stream log + pub/sub) and transactional outbox rows."""

from datetime import UTC, datetime
from typing import Any

import orjson
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection
from ulid import ULID

from komputy_workers.contracts import QUEUE_OF
from komputy_workers.runtime.db import table, tenant_tx
from komputy_workers.runtime.redis import redis


async def _emit(scope: str, ident: str, event: dict[str, Any]) -> None:
    log = f"rtlog:{scope}:{ident}"
    msg_id = await redis.xadd(log, {"m": orjson.dumps(event)}, maxlen=1000, approximate=True)
    await redis.expire(log, 86400)
    hint = {
        "id": msg_id.decode() if isinstance(msg_id, bytes) else msg_id,
        "type": event["type"],
        "data": event["data"],
    }
    await redis.publish(f"rt:{scope}:{ident}", orjson.dumps(hint))


async def publish(tenant_id: str, type: str, data: dict[str, Any], user_id: str | None = None) -> None:
    event = {"type": type, "tenantId": tenant_id, "data": data, "at": datetime.now(UTC).isoformat()}
    await _emit("tenant", tenant_id, event)
    if user_id:
        await _emit("user", user_id, event)


async def progress(tenant_id: str, run_id: str, stage: str, pct: float) -> None:
    async with tenant_tx(tenant_id) as conn:
        await conn.execute(
            text(
                "update ecl_runs set engine_progress = jsonb_set(coalesce(engine_progress, '{}'::jsonb),"
                " array[:stage], to_jsonb(cast(:pct as numeric)), true), updated_at = now() where id = :run_id"
            ),
            {"stage": stage, "pct": pct, "run_id": run_id},
        )
    await publish(tenant_id, "ecl.run.progress", {"runId": run_id, "stage": stage, "pct": pct})


async def outbox_add(conn: AsyncConnection, type: str, payload: dict[str, Any], tenant_id: str | None = None) -> str:
    """Insert an outbox row inside the caller's transaction; the API relays it."""
    row_id = str(ULID())
    await conn.execute(
        table("outbox")
        .insert()
        .values(id=row_id, tenant_id=tenant_id, type=type, queue=QUEUE_OF.get(type, "default"), payload=payload)
    )
    return row_id
