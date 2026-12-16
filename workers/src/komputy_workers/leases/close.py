"""Journal batch generation (C = komputy_server apps/leases/close.py). batch(P) = books through P − posted through P−1;
anything beyond P's own month is a catch-up line, so locked months are never rewritten."""

from collections import defaultdict
from datetime import date
from decimal import Decimal
from typing import Any

from sqlalchemy import and_, not_, select

from komputy_workers.contracts import LeasesGenerateJournalsPayload
from komputy_workers.leases import fx
from komputy_workers.leases.common import (
    checksum,
    entity_of,
    in_force,
    invalid,
    new_id,
    now,
    segment_inputs,
    setup_versions,
)
from komputy_workers.leases.domain.dates import month_end
from komputy_workers.leases.domain.engine import contract_flows
from komputy_workers.runtime.db import metadata, table, tenant_tx
from komputy_workers.runtime.events import publish
from komputy_workers.runtime.registry import JobContext, job

STEPS = ["cutoff", "rates", "events", "generate", "matching", "reconcile", "approve", "post"]
ZERO = Decimal(0)
TOL = Decimal("0.005")
C = Decimal("0.01")


async def books_of(conn: Any, tenant_id: str) -> list[Any]:
    t = table("lease_books")
    return list((await conn.execute(select(t).where(t.c.tenant_id == tenant_id))).all())


async def source_checksum(conn: Any, tenant_id: str) -> str:
    """C:95. Nest recomputes this for the `generate` step issue (leases-close.service sourceChecksum, same bytes).

    A batch depends on each lease's approved chain, on its journals as stored (a rebuild after an engine fix or a
    framework change keeps the chain but changes these; journals_checksum is md5(journals::text), kept by Postgres)
    and on the approved exchange-rate versions it was translated with."""
    from komputy_workers.leases.sme import books_table

    t = await books_table(conn)
    rows = (
        await conn.execute(
            select(t.c.lease_id, t.c.chain_checksum, t.c.journals_checksum)
            .where(t.c.tenant_id == tenant_id)
            .order_by(t.c.lease_id)
        )
    ).all()
    fx_ids = [v.id for v in await setup_versions(conn, tenant_id, "fx") if v.status == "approved"]
    return checksum({"books": [list(r) for r in rows], "fx": fx_ids})


async def posted_of(conn: Any, tenant_id: str) -> dict[str, dict[str, Decimal]]:
    t = table("lease_posted_balances")
    out: dict[str, dict[str, Decimal]] = defaultdict(dict)
    for r in (await conn.execute(select(t).where(t.c.tenant_id == tenant_id))).all():
        out[r.lease_id][r.account] = r.amount
    return out


async def fx_context(conn: Any, tenant_id: str, key: str) -> tuple[str, dict[str, str], dict[str, fx.Rates]]:
    """The functional currency, each lease's currency, and the exchange rates in force at the period end."""
    e = await entity_of(conn, tenant_id)
    lt = table("leases")
    cur = dict((await conn.execute(select(lt.c.id, lt.c.currency).where(lt.c.tenant_id == tenant_id))).all())
    v = in_force(await setup_versions(conn, tenant_id, "fx"), month_end(key))
    return (e.currency if e else ""), cur, fx.rates_of(v.data if v else None)


async def build_batch_lines(conn: Any, tenant_id: str, key: str, fx_balances: dict[str, Any] | None = None) -> list[dict[str, Any]]:
    """C:275-317. A lease in another currency is translated first (IAS 21); its balances go to `fx_balances`."""
    posted = await posted_of(conn, tenant_id)
    functional, currency_of, rates = await fx_context(conn, tenant_id, key)
    out: list[dict[str, Any]] = []
    for b in await books_of(conn, tenant_id):
        if not b.journals:
            continue
        journals = b.journals
        c = currency_of.get(b.lease_id)
        if c and functional and c != functional:
            try:
                journals = fx.translate(b.journals, rates.get(c, {}), key, c)
            except fx.MissingRate as e:
                raise invalid(f"{e} Add it in Settings under exchange rates, then generate again.") from e
            if fx_balances is not None:
                bal = defaultdict(lambda: ZERO)
                for j in journals:
                    bal[j["account"]] += Decimal(j["debit"]) - Decimal(j["credit"])
                fx_balances[b.lease_id] = {"currency": c, "liab": f"{-bal['lease_liability']:.2f}", "rou": f"{bal['rou_cost'] + bal['rou_accdep']:.2f}"}
        through: dict[str, Decimal] = defaultdict(lambda: ZERO)
        normal: dict[tuple[str, str], Decimal] = defaultdict(lambda: ZERO)
        for j in journals:
            if j["month"] > key:
                continue
            signed = Decimal(j["debit"]) - Decimal(j["credit"])
            through[j["account"]] += signed
            if j["month"] == key:
                normal[(j["account"], j["kind"])] += signed
        normal_by_acc: dict[str, Decimal] = defaultdict(lambda: ZERO)
        for (acc, kind), v in normal.items():
            normal_by_acc[acc] += v
            if v:
                out.append(
                    {
                        "leaseId": b.lease_id,
                        "account": acc,
                        "kind": kind,
                        "debit": v if v > 0 else ZERO,
                        "credit": -v if v < 0 else ZERO,
                        "catchUp": False,
                    }
                )
        for acc in set(through) | set(posted.get(b.lease_id, {})):
            due = through[acc] - posted.get(b.lease_id, {}).get(acc, ZERO) - normal_by_acc[acc]
            if abs(due) >= TOL:  # back-dated change affecting locked months
                out.append(
                    {
                        "leaseId": b.lease_id,
                        "account": acc,
                        "kind": "remeasurement",
                        "debit": due if due > 0 else ZERO,
                        "credit": -due if due < 0 else ZERO,
                        "catchUp": True,
                    }
                )
    return out


async def expected_payments(conn: Any, tenant_id: str, close_id: str, period: str, settled: set[str] = frozenset()) -> int:
    """C:394-442: scheduled payments this month become 'late' rows until an AP/bank file is matched: every lease with
    books, on the balance sheet or expensed, because the rent leaves the bank either way.

    A lease in another currency also carries the payment in the functional currency at the month's average rate, so a
    bank line in either currency can match it (IAS 21.22: the rate on the day, for which the average is a proxy).
    `settled`: leases already matched or resolved this month, left as they are.
    """
    start, end = f"{period}-01", month_end(period)
    functional, currency_of, rates = await fx_context(conn, tenant_id, period)
    ct, lt, bt, vt = table("lease_counterparties"), table("leases"), table("lease_books"), table("lease_versions")
    if "expected_functional" not in table("lease_actual_payments").c:  # columns from migration 0018
        await conn.run_sync(lambda c: metadata.reflect(c, only=["lease_actual_payments"], extend_existing=True))
    pt = table("lease_actual_payments")
    names = dict((await conn.execute(select(ct.c.id, ct.c.name).where(ct.c.tenant_id == tenant_id))).all())
    n = 0
    for lease in (
        await conn.execute(
            select(lt).join(bt, bt.c.lease_id == lt.c.id).where(lt.c.tenant_id == tenant_id)
        )
    ).all():
        if lease.id in settled:
            continue
        chain = list((await conn.execute(select(vt).where(vt.c.lease_id == lease.id, vt.c.status == "approved").order_by(vt.c.n))).all())
        if not chain:
            continue
        c = currency_of.get(lease.id)
        foreign = bool(c and functional and c != functional)
        avg = (rates.get(c, {}).get(period) or (None, None))[1] if foreign else None
        for i, f in enumerate(contract_flows(segment_inputs(chain))):
            if start <= f.date <= end and f.amount:
                fx_cols = {"currency": c, "expected_functional": (f.amount * avg).quantize(Decimal("0.01")) if avg else None} if foreign else {}
                await conn.execute(
                    pt.insert().values(
                        id=new_id(),
                        tenant_id=tenant_id,
                        close_id=close_id,
                        date=date.fromisoformat(f.date),
                        vendor=names.get(lease.counterparty_id, "-"),
                        amount=ZERO,
                        reference=f"EXP-{period.replace('-', '')}-{lease.code}-{i}",
                        lease_id=lease.id,
                        expected=f.amount,
                        match="late",
                        **fx_cols,
                    )
                )
                n += 1
    return n


@job("leases.generate_journals")
async def generate_journals(payload: LeasesGenerateJournalsPayload, ctx: JobContext) -> dict:
    """C:320-388 data part (N3 checks role and runs the audit)."""
    tid, user = payload.tenantId, payload.requestedBy or ""
    crt, jbt, jlt, pt, pdt = (
        table("lease_close_runs"),
        table("lease_journal_batches"),
        table("lease_journal_lines"),
        table("lease_actual_payments"),
        table("lease_periods"),
    )
    async with tenant_tx(tid) as conn:
        c = (
            await conn.execute(
                select(crt).where(crt.c.tenant_id == tid, crt.c.id == payload.closeRunId).with_for_update()
            )
        ).first()
        if c is None:
            raise invalid("Start the close first.")
        key = c.period
        p = (await conn.execute(select(pdt).where(pdt.c.tenant_id == tid, pdt.c.key == key).with_for_update())).first()
        if p is None or p.status == "locked":
            raise invalid("This period is locked.")
        steps = [dict(s) for s in c.steps]
        if steps[STEPS.index("generate")]["status"] == "locked":
            raise invalid("Finish the earlier steps first.")
        if c.batch_id:
            old = (await conn.execute(select(jbt).where(jbt.c.id == c.batch_id))).first()
            if old and old.status != "draft":
                raise invalid("The batch is already approved. Reopen it to regenerate.")
            if old:
                await conn.execute(jbt.delete().where(jbt.c.id == old.id))  # lines cascade
        e = await entity_of(conn, tid, lock=True)
        seq = e.batch_seq + 1
        await conn.execute(
            table("lease_entities").update().where(table("lease_entities").c.id == e.id).values(batch_seq=seq)
        )
        batch_id, code = new_id(), f"JB-{key.replace('-', '')}-{seq:03d}"
        await conn.execute(
            jbt.insert().values(
                id=batch_id,
                tenant_id=tid,
                code=code,
                period=key,
                type="period",
                status="draft",
                source_checksum=await source_checksum(conn, tid),
                idempotency_key=f"{tid}:{key}:{seq}",
                created_by=user,
            )
        )
        balances: dict[str, Any] = {}
        lines = await build_batch_lines(conn, tid, key, balances)
        if balances:
            if "fx_balances" not in jbt.c:  # column from migration 0016; a worker reflected before it re-reads the table
                await conn.run_sync(lambda c: metadata.reflect(c, only=["lease_journal_batches"], extend_existing=True))
                jbt = metadata.tables["lease_journal_batches"]
            await conn.execute(jbt.update().where(jbt.c.id == batch_id).values(fx_balances=balances))
        if lines:
            await conn.execute(
                jlt.insert(),
                [
                    {
                        "tenant_id": tid,
                        "batch_id": batch_id,
                        "lease_id": ln["leaseId"],
                        "account": ln["account"],
                        "kind": ln["kind"],
                        "debit": ln["debit"].quantize(C),
                        "credit": ln["credit"].quantize(C),
                        "catch_up": ln["catchUp"],
                    }
                    for ln in lines
                ],
            )
        # regenerating follows the leases as they are now: one approved or changed since gets its payments, and what
        # someone already matched or settled stays
        open_ = and_(pt.c.match == "late", pt.c.resolution.is_(None))
        settled = set((await conn.execute(select(pt.c.lease_id).where(pt.c.close_id == c.id, pt.c.expected.is_not(None), not_(open_)))).scalars())
        await conn.execute(pt.delete().where(pt.c.close_id == c.id, open_, pt.c.lease_id.not_in(settled)))
        n_pay = await expected_payments(conn, tid, c.id, key, settled)
        unsettled = (await conn.execute(select(pt.c.id).where(pt.c.close_id == c.id, pt.c.match != "matched", pt.c.resolution.is_(None)).limit(1))).first()

        at = now().isoformat()
        steps[STEPS.index("generate")].update(status="done", doneBy=user, doneAt=at)
        nxt = steps[STEPS.index("matching")]
        if nxt["status"] == "locked" or unsettled:
            nxt.update(status="todo", doneBy=None, doneAt=None)
        for sid in ("reconcile", "approve", "post"):  # regenerating invalidates later steps
            s = steps[STEPS.index(sid)]
            if s["status"] != "locked":
                s.update(
                    status="todo"
                    if sid == "reconcile" and steps[STEPS.index("matching")]["status"] in ("done", "warning")
                    else "locked",
                    doneBy=None,
                    doneAt=None,
                )
        await conn.execute(crt.update().where(crt.c.id == c.id).values(batch_id=batch_id, steps=steps))
    await publish(tid, "leases.close.generated", {"period": key, "batchId": batch_id})
    return {"batchId": batch_id, "code": code, "lines": len(lines), "expectedPayments": n_pay}
