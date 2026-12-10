import argparse
import asyncio
import importlib
import signal

from bullmq import Worker

from komputy_workers.runtime import heartbeat
from komputy_workers.runtime.config import settings
from komputy_workers.runtime.redis import redis
from komputy_workers.runtime.registry import dispatch

JOB_MODULES = [
    *(
        f"komputy_workers.ecl.{m}"
        for m in ("validate", "preview", "compute", "workbooks", "reports", "bundle", "sample")
    ),
    *(f"komputy_workers.leases.{m}" for m in ("calculate", "events", "imports", "intake.jobs", "close", "reports", "books", "rulebook")),
    "komputy_workers.platform.purge",
]


async def _run(queues: list[str], concurrency: int, name: str) -> None:
    for m in JOB_MODULES:
        importlib.import_module(m)
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(sig, stop.set)
    opts = {"connection": settings.REDIS_URL, "prefix": settings.BULLMQ_PREFIX, "concurrency": concurrency}
    # bullmq types processor as Future-returning and opts as a TypedDict; a coroutine fn and plain dict are what it uses.
    workers = [Worker(q, dispatch, opts) for q in queues]  # pyright: ignore[reportArgumentType]
    beat = asyncio.create_task(heartbeat.run(name, queues, stop))
    await stop.wait()
    await asyncio.gather(*(w.close() for w in workers))
    await beat  # deletes the heartbeat key
    await redis.aclose()


def main() -> None:
    p = argparse.ArgumentParser(prog="komputy-worker")
    p.add_argument("--queues", required=True, help="comma separated, e.g. ecl-io,leases")
    p.add_argument("--concurrency", type=int, default=1)
    p.add_argument("--name", default=settings.WORKER_NAME)
    a = p.parse_args()
    asyncio.run(_run([q.strip() for q in a.queues.split(",") if q.strip()], a.concurrency, a.name))


if __name__ == "__main__":
    main()
