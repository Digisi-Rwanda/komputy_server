from decimal import Decimal
from typing import Any

from sqlalchemy.dialects.postgresql import insert

from komputy_workers.contracts import LeasesCalculatePayload
from komputy_workers.leases import rules, sme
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
from komputy_workers.leases.domain import slb, sublease
from komputy_workers.leases.domain.engine import ENGINE_VERSION, SUBLEASE_EVENTS, compute, exempt_chain_expense
from komputy_workers.runtime.db import table, tenant_tx
from komputy_workers.runtime.errors import UserFacingError
from komputy_workers.runtime.registry import JobContext, job

C = Decimal("0.01")


async def write_books(conn: Any, lease: Any, chain: list[Any], dc: str) -> int:
    """CM:280 (re)compute and store the approved chain's schedule + journals. Returns the row count."""
    if not chain:
        raise invalid("Nothing approved to book.")
    inputs = segment_inputs(chain)
    fw = await sme.framework_of(conn, lease.tenant_id)
    exempt = is_exempt(chain[-1])  # one that stopped qualifying has both: expensed until then, on the balance sheet after
    treatment, classification = ("expensed" if exempt else "capitalised"), None
    if fw == sme.SMES:  # IFRS for SMEs Section 20: finance or operating
        row = await sme.pinned(conn, lease, chain, await sme.decision_of(conn, lease.tenant_id, lease.id))
        cks = sme.books_checksum(inputs, dc, fw, row)
        b = await sme.sme_books(conn, chain, row, dc)
        if not b["ok"]:
            raise invalid("The approved chain fails its integrity checks; nothing was saved.")
        rows, journals, segs = b["rows"], b["journals"], b["segments"]
        treatment, classification, exempt = b["treatment"], b["classification"], not rows  # a finance lease that became an operating lease keeps its schedule
    else:
        cks = sme.books_checksum(inputs, dc, fw, None)
        if exempt and (slb.facts(chain[0].terms) or {}).get("isSale"):  # an exempt leaseback (IFRS 16.5-6 with 100(a))
            sl, journals = slb.exempt_books(inputs, dc)  # with the income of any operating sublease of it
            rows, journals, segs = [], journals + sublease.exempt_books(chain[-1].terms)[1], [{"slb": sl.to_json()}]
        elif exempt:  # with the income of any operating sublease of it (B58(a))
            rows, journals, segs = [], exempt_chain_expense(inputs) + sublease.exempt_books(chain[-1].terms)[1], []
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
    t = await sme.books_table(conn)
    if "treatment" in t.c:  # columns from migration 0013; a worker reflected before it simply doesn't write them
        vals |= {"treatment": treatment, "classification": classification}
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
        fw = await sme.framework_of(conn, payload.tenantId)
        off_books, row = is_exempt(v), None
        versions = [v] if v.event == "initial" else [*chain_of(vs), v]
        if fw == sme.SMES and sme.financing(versions[0].terms):  # 23.51: a loan from the buyer, booked as IFRS 16.103 books it
            fw = "IFRS16"
        if fw == sme.SMES:  # an SME's operating lease isn't on the balance sheet either, and its class decides, not the exemption
            ch = chain_of(vs)
            row = await sme.decision_of(conn, payload.tenantId, lease.id)
            if ch:
                tr = await sme.treatment_of(conn, lease.id)
                off_books = bool(tr and tr.startswith("operating"))
            else:
                c0 = compute(sme.without_slb(segment_inputs([v])), dc)
                s0 = c0.segments[0]
                guide = await rules.params(conn, "sme_lease_classification", v.terms["commencementDate"])
                off_books = sme.classify(v, s0.L0 + s0.prepaid, row, guide)["class"] == "operating"
        if off_books:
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
            comp = None
            whole = [v] if v.event == "initial" else [*chain_of(vs), v]
            if fw != sme.SMES and is_exempt(v) and (slb.facts(whole[0].terms) or {}).get("isSale"):  # an exempt leaseback: the sale still has a gain to show
                try:
                    sl, js = slb.exempt_books(segment_inputs(whole), dc)
                except (KeyError, ValueError, ArithmeticError) as e:
                    raise UserFacingError("LEASE_INVALID", f"The sale can't be calculated: {e}") from e
                comp = {"rows": [], "journals": js, "segments": [{"slb": sl.to_json()}]}
            return {"errors": {}, "liability": "0.00", "rou": "0.00", "checksOk": True, "rows": 0, "computation": comp}
        versions = [v] if v.event == "initial" else [*chain_of(vs), v]
        # 20.11: an index change is contingent rent; a sublease leaves the lease as it was
        unchanged = fw == sme.SMES and v.event in ("index", *SUBLEASE_EVENTS)
        sublet = fw == sme.SMES and sme.sme_finance(sme.event_sublease(v) or {})  # 20.17: part of the asset leaves the books, or comes back
        try:
            c = compute(sme.own_inputs(versions, row, dc) if sublet else sme.with_change(versions[:-1], v, row, dc) if fw == sme.SMES else segment_inputs(versions), dc)  # Section 20: the leaseback is any lease
        except (KeyError, ValueError, ArithmeticError) as e:  # malformed terms the validator lets through
            raise UserFacingError("LEASE_INVALID", f"The schedule can't be calculated: {e}") from e
        seg = c.segments[-1]
        liab, rou = seg.L0.quantize(C), seg.R0.quantize(C)
        if unchanged:
            liab, rou = seg.liab_before.quantize(C), (seg.R0 if sublet else seg.rou_before).quantize(C)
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
