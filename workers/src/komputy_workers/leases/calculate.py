from decimal import Decimal
from typing import Any

from sqlalchemy.dialects.postgresql import insert

from komputy_workers.contracts import LeasesCalculatePayload
from komputy_workers.leases.common import (
    PENDING,
    chain_of,
    checksum,
    day_count,
    invalid,
    is_exempt,
    load,
    now,
    segment_inputs,
    validate_version,
)
from komputy_workers.leases.domain.engine import ENGINE_VERSION, compute, exempt_expense
from komputy_workers.runtime.db import table, tenant_tx
from komputy_workers.runtime.errors import UserFacingError
from komputy_workers.runtime.registry import JobContext, job

C = Decimal("0.01")


async def write_books(conn: Any, lease: Any, chain: list[Any], dc: str) -> int:
    """CM:280 (re)compute and store the approved chain's schedule + journals. Returns the row count."""
    if not chain:
        raise invalid("Nothing approved to book.")
    inputs = segment_inputs(chain)
    cks = checksum({"inputs": inputs, "dayCount": dc, "engine": ENGINE_VERSION})
    exempt = is_exempt(chain[0])
    if exempt:
        rows, journals, segs = [], exempt_expense(chain[-1].terms), []
    else:
        c = compute(inputs, dc)
        if not c.ok:
            raise invalid("The approved chain fails its integrity checks; nothing was saved.")
        rows, journals, segs = c.rows, c.journals, [s.to_json() for s in c.segments]
    vals = {
        "chain_checksum": cks,
        "engine_version": ENGINE_VERSION,
        "exempt": exempt,
        "rows": rows,
        "journals": journals,
        "segments": segs,
        "computed_at": now(),
    }
    t = table("lease_books")
    await conn.execute(
        insert(t)
        .values(lease_id=lease.id, tenant_id=lease.tenant_id, **vals)
        .on_conflict_do_update(index_elements=[t.c.lease_id], set_=vals)
    )
    return len(rows)


@job("leases.calculate")
async def calculate(payload: LeasesCalculatePayload, ctx: JobContext) -> dict:
    """S:553-579 (draft / event version → calc_* columns) and CM:280 write_books (mode "books")."""
    async with tenant_tx(payload.tenantId) as conn:
        lease, vs = await load(conn, payload.tenantId, payload.leaseId, lock=True)
        dc = await day_count(conn, payload.tenantId)
        if payload.mode == "books":
            n = await write_books(conn, lease, chain_of(vs), dc)
            return {"errors": {}, "liability": None, "rou": None, "checksOk": True, "rows": n, "computation": None}
        v = next((x for x in vs if x.id == payload.versionId and x.status in PENDING), None)
        if v is None:
            raise invalid("Nothing to calculate.")
        errs = await validate_version(conn, lease, v, vs)
        if errs:
            return {"errors": errs, "liability": None, "rou": None, "checksOk": False, "rows": 0, "computation": None}
        vt = table("lease_versions")
        if is_exempt(v):
            await conn.execute(
                vt.update()
                .where(vt.c.id == v.id)
                .values(
                    calc_liability=Decimal(0),
                    calc_rou=Decimal(0),
                    calc_checks_ok=True,
                    calc_at=now(),
                    input_checksum=checksum({"v": v.terms, "a": v.assessment}),
                    engine_version=ENGINE_VERSION,
                )
            )
            return {"errors": {}, "liability": "0.00", "rou": "0.00", "checksOk": True, "rows": 0, "computation": None}
        versions = [v] if v.event == "initial" else [*chain_of(vs), v]
        try:
            c = compute(segment_inputs(versions), dc)
        except (KeyError, ValueError, ArithmeticError) as e:  # malformed terms the validator lets through
            raise UserFacingError("LEASE_INVALID", f"The schedule can't be calculated: {e}") from e
        seg = c.segments[-1]
        liab, rou = seg.L0.quantize(C), seg.R0.quantize(C)
        await conn.execute(
            vt.update()
            .where(vt.c.id == v.id)
            .values(
                calc_liability=liab,
                calc_rou=rou,
                calc_checks_ok=c.ok,
                calc_at=now(),
                input_checksum=checksum({"inputs": segment_inputs(versions), "dayCount": dc}),
                engine_version=ENGINE_VERSION,
            )
        )
        return {
            "errors": {},
            "liability": f"{liab:.2f}",
            "rou": f"{rou:.2f}",
            "checksOk": c.ok,
            "rows": len(c.rows),
            "computation": c.to_json(),
        }
