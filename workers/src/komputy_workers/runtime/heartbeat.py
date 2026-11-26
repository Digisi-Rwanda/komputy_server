import asyncio
import os
import socket
from datetime import UTC, datetime
from importlib.metadata import version as pkg_version

import orjson

from komputy_workers.runtime.config import settings
from komputy_workers.runtime.redis import redis

VERSION = pkg_version("komputy-workers") + (f"+{settings.GIT_SHA}" if settings.GIT_SHA else "")


def _key(name: str) -> str:
    return f"worker:heartbeat:{name}"


async def run(name: str, queues: list[str], stop: asyncio.Event) -> None:
    started = datetime.now(UTC).isoformat()
    base = {"name": name, "version": VERSION, "host": socket.gethostname(), "pid": os.getpid(), "queues": queues}
    try:
        while not stop.is_set():
            beat = {**base, "startedAt": started, "at": datetime.now(UTC).isoformat()}
            await redis.set(_key(name), orjson.dumps(beat), ex=30)
            try:
                await asyncio.wait_for(stop.wait(), timeout=10)
            except TimeoutError:
                pass
    finally:
        await redis.delete(_key(name))
