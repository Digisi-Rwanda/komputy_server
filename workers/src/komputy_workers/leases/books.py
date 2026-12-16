"""Cross-tenant lease crons (J = komputy_server apps/leases/jobs.py), run in a system (tenantless) transaction."""

from datetime import date, timedelta
from typing import Any

from sqlalchemy import select

from komputy_workers.contracts import LeasesAlertsDataPayload, LeasesVerifyBooksPayload
from komputy_workers.leases import sme
from komputy_workers.leases.common import day_count, notify, segment_inputs
from komputy_workers.leases.domain.dates import month_end
from komputy_workers.runtime.db import system_tx, table
from komputy_workers.runtime.registry import JobContext, job


@job("leases.verify_books")
async def verify_books(payload: LeasesVerifyBooksPayload, ctx: JobContext) -> dict:
    """J:476-509: flag leases whose stored books no longer match their approved inputs."""
    bt, vt, lt = table("lease_books"), table("lease_versions"), table("leases")
    flagged = checked = 0
    async with system_tx() as conn:
        dcs: dict[str, str] = {}
        fws: dict[str, str] = {}
        for books in (await conn.execute(select(bt))).all():
            checked += 1
            chain = list(
                (
                    await conn.execute(
                        select(vt).where(vt.c.lease_id == books.lease_id, vt.c.status == "approved").order_by(vt.c.n)
                    )
                ).all()
            )
            if books.tenant_id not in dcs:
                dcs[books.tenant_id] = await day_count(conn, books.tenant_id)
                fws[books.tenant_id] = await sme.framework_of(conn, books.tenant_id)
            fw = fws[books.tenant_id]
            row = await sme.decision_of(conn, books.tenant_id, books.lease_id) if fw == sme.SMES else None
            expected = sme.books_checksum(segment_inputs(chain), dcs[books.tenant_id], fw, row)
            lz = (await conn.execute(select(lt).where(lt.c.id == books.lease_id))).first()
            bad = expected != books.chain_checksum
            if lz and lz.verification_failed != bad:
                await conn.execute(lt.update().where(lt.c.id == lz.id).values(verification_failed=bad))
                if bad:
                    flagged += 1
                    await notify(
                        conn,
                        books.tenant_id,
                        "*",
                        f"{lz.code}: stored schedule no longer matches its inputs",
                        "Recalculate and reapprove, or contact support if this is unexpected.",
                        f"/leases/{lz.id}",
                    )
    return {"checked": checked, "flagged": flagged}


@job("leases.alerts_data")
async def alerts_data(payload: LeasesAlertsDataPayload, ctx: JobContext) -> dict:
    """J:410-473: notice deadlines ≤ 90 days, expiries ≤ 60 days, ended-but-open periods; once per (lease, key)."""
    d = payload.asOf or date.today()
    at, lt, vt, pt = table("lease_alerts_sent"), table("leases"), table("lease_versions"), table("lease_periods")
    sent = 0
    async with system_tx() as conn:
        seen = {(a.lease_id, a.key) for a in (await conn.execute(select(at.c.lease_id, at.c.key))).all()}

        async def once(tenant_id: str, lease_id: str, key: str, to: str, title: str, body: str, href: str) -> None:
            nonlocal sent
            if (lease_id, key) in seen:
                return
            seen.add((lease_id, key))
            await conn.execute(at.insert().values(tenant_id=tenant_id, lease_id=lease_id, key=key))
            await notify(conn, tenant_id, to, title, body, href)
            sent += 1

        leases: dict[str, Any] = {lz.id: lz for lz in (await conn.execute(select(lt))).all()}
        latest: dict[str, Any] = {}
        for v in (await conn.execute(select(vt).where(vt.c.status == "approved").order_by(vt.c.n))).all():
            latest[v.lease_id] = v
        for lid, v in latest.items():
            lz = leases.get(lid)
            if lz is None or v.event == "termination":
                continue
            end = v.terms.get("endDate") or ""
            for o in (v.assessment or {}).get("options") or []:
                nd = o.get("noticeDate")
                if nd and d.isoformat() <= nd <= (d + timedelta(days=90)).isoformat():
                    await once(
                        lz.tenant_id,
                        lid,
                        f"notice:{o.get('id')}:{nd}",
                        lz.owner_id,
                        f"Notice deadline {nd}",
                        f"{lz.code} · {lz.name}: decide on the {o.get('months')}-month {o.get('type')} option",
                        f"/leases/{lid}",
                    )
            if end and d.isoformat() <= end <= (d + timedelta(days=60)).isoformat():
                await once(
                    lz.tenant_id,
                    lid,
                    f"expiry:{end}",
                    lz.owner_id,
                    f"Lease ends {end}",
                    f"{lz.code} · {lz.name}: renew, vacate or record a holdover",
                    f"/leases/{lid}",
                )
        for p in (await conn.execute(select(pt).where(pt.c.status == "open"))).all():
            if month_end(p.key) < d.isoformat():
                await once(
                    p.tenant_id,
                    f"period:{p.tenant_id}"[:26],
                    f"close:{p.key}",
                    "*",
                    f"Start the {p.key} close",
                    "The month has ended; lease journals are waiting to be generated.",
                    f"/leases/close/{p.key}",
                )
    return {"sent": sent}
