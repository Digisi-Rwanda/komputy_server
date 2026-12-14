"""Job name -> async handler; payload/result validated against the generated contracts."""

from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Any

from bullmq import Job, UnrecoverableError
from pydantic import BaseModel, ValidationError

from komputy_workers.contracts import JOBS
from komputy_workers.runtime import events
from komputy_workers.runtime.errors import UserFacingError


@dataclass(frozen=True)
class JobContext:
    id: str
    name: str
    attempt: int
    tenant_id: str
    run_id: str | None

    async def progress(self, stage: str, pct: float) -> None:
        if self.run_id is None:
            raise RuntimeError(f"{self.name}: progress() needs a runId in the payload")
        await events.progress(self.tenant_id, self.run_id, stage, pct)


Handler = Callable[[Any, JobContext], Awaitable[dict[str, Any]]]
HANDLERS: dict[str, Handler] = {}


def job(name: str) -> Callable[[Handler], Handler]:
    if name not in JOBS:
        raise KeyError(f"job {name!r} is not in contracts.JOBS")

    def register(fn: Handler) -> Handler:
        HANDLERS[name] = fn
        return fn

    return register


async def dispatch(job: Job, token: str) -> dict[str, Any]:
    handler = HANDLERS.get(job.name)
    if handler is None or job.name not in JOBS:
        raise UnrecoverableError(f"unknown job {job.name!r}")
    payload_model, result_model = JOBS[job.name]
    try:
        payload: BaseModel = payload_model.model_validate(job.data)
    except ValidationError as e:
        raise UnrecoverableError(f"invalid payload for {job.name}: {e}") from e
    ctx = JobContext(
        id=str(job.id),
        name=job.name,
        attempt=job.attemptsMade + 1,
        tenant_id=getattr(payload, "tenantId", ""),
        run_id=getattr(payload, "runId", None),
    )
    from komputy_workers.runtime.db import load_schema  # here, so importing the registry needs no database

    await load_schema()
    try:
        result = await handler(payload, ctx)
    except UserFacingError as e:
        # The message carries the code so the API can surface it ("EC-12: ...").
        raise UnrecoverableError(str(e)) from e
    return result_model.model_validate(result).model_dump(mode="json")
