from sqlalchemy import delete

from komputy_workers.contracts import PlatformPurgeTenantPayload
from komputy_workers.runtime.db import metadata, system_tx
from komputy_workers.runtime.registry import JobContext, job
from komputy_workers.runtime.storage import delete_prefix

ENGINE_PREFIXES = ("ecl_", "lease_")  # engine/result tables; Nest purges the rest (tenancy, audit, files rows)


@job("platform.purge_tenant")
async def purge_tenant(payload: PlatformPurgeTenantPayload, ctx: JobContext) -> dict:
    """platform/jobs.py:249-263: every stored object and every engine row of a closed workspace. Idempotent."""
    objects = await delete_prefix(f"t/{payload.tenantId}/")
    rows = 0
    async with system_tx() as conn:  # reflects the schema on entry
        for t in reversed(metadata.sorted_tables):  # children before parents
            if "tenant_id" in t.c and (t.name == "leases" or t.name.startswith(ENGINE_PREFIXES)):
                rows += (await conn.execute(delete(t).where(t.c.tenant_id == payload.tenantId))).rowcount or 0
    return {"deletedObjects": objects, "deletedRows": rows}
