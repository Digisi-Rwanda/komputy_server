"""Lease jobs end to end against the Drizzle schema (test Postgres + MinIO).

Ported from komputy_server tests/integration/test_leases_api.py. The HTTP workflow (draft CRUD, submit,
decision, close steps, post, lock) is Nest's, so those transitions are simulated with plain SQL here and
only the jobs are exercised.
"""

from __future__ import annotations

import hashlib
from datetime import date
from decimal import Decimal
from typing import Any

import pytest
from sqlalchemy import select, text
from ulid import ULID

from komputy_workers.contracts import JOBS
from komputy_workers.leases.books import alerts_data, verify_books
from komputy_workers.leases.calculate import calculate
from komputy_workers.leases.close import STEPS, generate_journals
from komputy_workers.leases.events import event_preview
from komputy_workers.leases.imports import import_commit, import_validate
from komputy_workers.leases.reports import report
from komputy_workers.platform.purge import purge_tenant
from komputy_workers.runtime.db import table, tenant_tx
from komputy_workers.runtime.registry import JobContext
from komputy_workers.runtime.storage import put_bytes

pytestmark = pytest.mark.integration
PREP, REV = "01PREPARER00000000000000AA", "01REVIEWER00000000000000AA"

TERMS = {
    "commencementDate": "2027-01-01",
    "endDate": "2029-12-31",
    "manualLines": [],
    "nonLeasePerPayment": "0",
    "separateNonLease": True,
    "prepaidBeforeCommencement": "0",
    "initialDirectCosts": "0",
    "incentivesReceived": "0",
    "restorationEstimate": "0",
    "paymentRule": {
        "amount": "10000",
        "frequency": "annual",
        "timing": "arrears",
        "escalation": {"type": "none"},
        "rentFreeMonths": 0,
    },
}
ASSESS = {
    "identifiedAsset": True,
    "rightToControl": True,
    "exemption": "none",
    "exemptionRationale": "",
    "options": [],
    "purchaseOption": {"exists": False, "reasonablyCertain": None, "rationale": ""},
    "termRationale": "Contract",
}
ACCOUNTS = [
    "rou_cost",
    "rou_accdep",
    "lease_liability",
    "interest_expense",
    "depreciation_expense",
    "cash_payable",
    "restoration_provision",
    "idc_clearing",
    "incentive_receivable",
    "modification_gain_loss",
    "lease_expense",
]


def nid() -> str:
    return str(ULID())


async def run(fn: Any, name: str, tid: str, **payload: Any) -> dict:
    """Validate payload and result against the generated contract, like registry.dispatch."""
    pm, rm = JOBS[name]
    p = pm.model_validate(payload)
    ctx = JobContext(id=nid(), name=name, attempt=1, tenant_id=tid, run_id=None)
    return rm.model_validate(await fn(p, ctx)).model_dump(mode="json")


@pytest.fixture
async def tid():
    t = nid()
    yield t
    await run(purge_tenant, "platform.purge_tenant", t, tenantId=t, requestedBy=None)


async def setup(tid: str, period: str = "2027-01") -> None:
    async with tenant_tx(tid) as c:
        # Notifications reference users, so the maker and checker must exist.
        for uid, name in ((PREP, "Prep"), (REV, "Rev")):
            await c.execute(
                text("INSERT INTO users (id, email, name) VALUES (:i, :e, :n) ON CONFLICT (id) DO NOTHING"),
                {"i": uid, "e": f"{name.lower()}@jobs.test", "n": name},
            )
        await c.execute(
            table("lease_entities")
            .insert()
            .values(
                id=nid(), tenant_id=tid, name="Zenith Bank", currency="USD", country="Rwanda", book_name="IFRS book"
            )
        )
        await c.execute(table("lease_periods").insert().values(id=nid(), tenant_id=tid, key=period, reopen_log=[]))
        pts = [{"currency": "USD", "termYears": y, "rate": r} for y, r in ((1, "0.08"), (3, "0.10"), (5, "0.11"))]
        for kind, data in (
            ("policies", {"dayCount": "periodic", "shortTermClasses": ["vehicles"]}),
            ("curves", {"source": "Treasury memo", "points": pts}),
            ("gl", {"accounts": {k: str(1000 + i) for i, k in enumerate(ACCOUNTS)}}),
        ):
            await c.execute(
                table("lease_setup_versions")
                .insert()
                .values(
                    id=nid(),
                    tenant_id=tid,
                    kind=kind,
                    version=1,
                    effective_from=date(2020, 1, 1),
                    status="approved",
                    reason="Initial setup",
                    data=data,
                    created_by=PREP,
                )
            )


async def approve(tid: str, version_id: str, lease_id: str, expensed: bool = False) -> None:
    """Nest decide(approve): status + effective date, then the books job."""
    async with tenant_tx(tid) as c:
        vt = table("lease_versions")
        v = (await c.execute(select(vt).where(vt.c.id == version_id))).first()
        eff = date.fromisoformat(v.terms["commencementDate"]) if v.event == "initial" else v.effective_date
        await c.execute(vt.update().where(vt.c.id == version_id).values(status="approved", effective_date=eff))
    r = await run(
        calculate,
        "leases.calculate",
        tid,
        tenantId=tid,
        leaseId=lease_id,
        versionId=None,
        mode="books",
        requestedBy=REV,
    )
    assert expensed or r["rows"] > 0


async def approved_lease(tid: str, terms: dict | None = None, assess: dict | None = None) -> str:
    lid, vid, cp = nid(), nid(), nid()
    async with tenant_tx(tid) as c:
        ent = (await c.execute(select(table("lease_entities")))).first()
        await c.execute(table("lease_counterparties").insert().values(id=cp, tenant_id=tid, name=f"Vision {cp}"))
        n = (await c.execute(text("select count(*) from leases"))).scalar() + 1
        await c.execute(
            table("leases")
            .insert()
            .values(
                id=lid,
                tenant_id=tid,
                code=f"L-{n:04d}",
                name="HQ",
                asset_class="property",
                counterparty_id=cp,
                entity_id=ent.id,
                currency="USD",
                owner_id=PREP,
            )
        )
        await c.execute(
            table("lease_versions")
            .insert()
            .values(
                id=vid,
                tenant_id=tid,
                lease_id=lid,
                n=1,
                status="draft",
                event="initial",
                reason="New lease",
                terms=terms or TERMS,
                assessment=assess or ASSESS,
                rate={"value": "0.10", "source": "override", "reason": "Blueprint example"},
                comments=[],
                created_by=PREP,
            )
        )
    r = await run(
        calculate, "leases.calculate", tid, tenantId=tid, leaseId=lid, versionId=vid, mode="version", requestedBy=PREP
    )
    assert r["errors"] == {} and r["checksOk"] and r["computation"]
    await approve(tid, vid, lid, expensed=assess is not None)
    return lid


async def test_calculate_validation_errors(tid: str) -> None:
    await setup(tid)
    lid = await approved_lease(tid)
    vid = nid()
    async with tenant_tx(tid) as c:
        await c.execute(
            table("lease_versions")
            .insert()
            .values(
                id=vid,
                tenant_id=tid,
                lease_id=lid,
                n=2,
                status="draft",
                event="index",
                reason="",
                terms=TERMS,
                assessment=ASSESS,
                rate={"value": "0.10"},
                comments=[],
                created_by=PREP,
            )
        )
    r = await run(
        calculate, "leases.calculate", tid, tenantId=tid, leaseId=lid, versionId=vid, mode="version", requestedBy=PREP
    )
    assert r["errors"] == {"effectiveDate": "Effective date is required.", "reason": "Describe the change."}


async def test_events_match_golden(tid: str) -> None:
    await setup(tid)
    lid = await approved_lease(tid)
    ev = {"event": "index", "effectiveDate": "2028-01-01", "newAmount": "10500", "reason": "CPI +5%"}
    pv = await run(event_preview, "leases.event_preview", tid, tenantId=tid, leaseId=lid, event=ev, requestedBy=PREP)
    assert pv["segment"]["liabAdj"] == "867.77" and pv["ok"] and pv["draft"]["n"] == 2

    fresh = await approved_lease(tid)
    mod = {
        "event": "modification",
        "effectiveDate": "2028-01-01",
        "newAmount": "5000",
        "scopeDecrease": "0.5",
        "reason": "Half the space",
        "rate": {"value": "0.10", "source": "override", "reason": "same"},
    }
    pv = await run(event_preview, "leases.event_preview", tid, tenantId=tid, leaseId=fresh, event=mod, requestedBy=PREP)
    assert pv["segment"]["gainLoss"] == "388.18"
    term = {"event": "termination", "effectiveDate": "2028-01-01", "terminationPenalty": "1000", "reason": "Exit"}
    pv = await run(
        event_preview, "leases.event_preview", tid, tenantId=tid, leaseId=fresh, event=term, requestedBy=PREP
    )
    assert pv["segment"]["gainLoss"] == "-223.64"
    bad = await run(
        event_preview,
        "leases.event_preview",
        tid,
        tenantId=tid,
        leaseId=fresh,
        event={"event": "index"},
        requestedBy=PREP,
    )
    assert bad["errors"] == {"effectiveDate": "Choose the effective date."}


async def start_event(tid: str, lid: str, ev: dict) -> None:
    """Nest start_event: insert the previewed draft, calculate it, approve."""
    pv = await run(event_preview, "leases.event_preview", tid, tenantId=tid, leaseId=lid, event=ev, requestedBy=PREP)
    d, vid = pv["draft"], nid()
    async with tenant_tx(tid) as c:
        await c.execute(
            table("lease_versions")
            .insert()
            .values(
                id=vid,
                tenant_id=tid,
                lease_id=lid,
                n=d["n"],
                status="draft",
                event=d["event"],
                effective_date=date.fromisoformat(d["effectiveDate"]),
                reason=d["reason"],
                terms=d["terms"],
                assessment=d["assessment"],
                rate=d["rate"],
                scope_decrease=Decimal(d["scopeDecrease"]) if d.get("scopeDecrease") else None,
                comments=[],
                created_by=PREP,
            )
        )
    r = await run(
        calculate, "leases.calculate", tid, tenantId=tid, leaseId=lid, versionId=vid, mode="version", requestedBy=PREP
    )
    assert r["checksOk"]
    await approve(tid, vid, lid)


async def test_an_impaired_asset_reaches_the_books(tid: str) -> None:
    """IFRS 16.33: the asset is written down, what is owed isn't, and month-end posts the loss."""
    await setup(tid)
    lid = await approved_lease(tid)
    ask = {"event": "impairment", "effectiveDate": "2027-12-31", "reason": "The shop closed", "impairment": {"basis": "worth", "amount": "10000", "method": "use"}}
    async with tenant_tx(tid) as c:
        before = {r["month"]: r for r in (await c.execute(select(table("lease_books").c.rows).where(table("lease_books").c.lease_id == lid))).scalar()}
    pv = await run(event_preview, "leases.event_preview", tid, tenantId=tid, leaseId=lid, event=ask, requestedBy=PREP)
    assert pv["impairment"]["before"] == before["2027-12"]["rouClosing"] and pv["impairment"]["after"] == "10000.00"
    await start_event(tid, lid, ask)
    async with tenant_tx(tid) as c:
        b = (await c.execute(select(table("lease_books")).where(table("lease_books").c.lease_id == lid))).first()
    rows = {r["month"]: r for r in b.rows}
    assert rows["2027-12"]["rouClosing"] == "10000.00" and all(rows[m]["liabClosing"] == before[m]["liabClosing"] for m in before)
    assert [j["debit"] for j in b.journals if j["account"] == "impairment_loss"] == [pv["impairment"]["loss"]]


async def close_period(tid: str, key: str, lock: bool) -> dict:
    """Nest start + cutoff/rates/events, then generate; optionally post + lock (posted balances in SQL)."""
    cid = nid()
    steps = [{"id": s, "status": "done" if i < 3 else "todo" if i == 3 else "locked"} for i, s in enumerate(STEPS)]
    async with tenant_tx(tid) as c:
        await c.execute(
            table("lease_close_runs").insert().values(id=cid, tenant_id=tid, period=key, steps=steps, started_by=PREP)
        )
        await c.execute(
            table("lease_periods").update().where(table("lease_periods").c.key == key).values(status="closing")
        )
    g = await run(generate_journals, "leases.generate_journals", tid, tenantId=tid, closeRunId=cid, requestedBy=PREP)
    async with tenant_tx(tid) as c:
        lt = table("lease_journal_lines")
        lines = list((await c.execute(select(lt).where(lt.c.batch_id == g["batchId"]))).all())
    assert lines and sum(ln.debit for ln in lines) == sum(ln.credit for ln in lines)
    rec = await run(
        report,
        "leases.report",
        tid,
        tenantId=tid,
        reportKind="reconciliation",
        period=key,
        leaseId=None,
        requestedBy=PREP,
    )
    assert all(r["ok"] for r in rec["data"]["reconciliations"]), rec
    if lock:
        async with tenant_tx(tid) as c:
            await c.execute(
                text(
                    "insert into lease_posted_balances (tenant_id, lease_id, account, amount)"
                    " select tenant_id, lease_id, account, sum(debit - credit) from lease_journal_lines"
                    " where batch_id = :b group by tenant_id, lease_id, account"
                    " on conflict (lease_id, account) do update set amount = lease_posted_balances.amount + excluded.amount"
                ),
                {"b": g["batchId"]},
            )
            pt = table("lease_periods")
            await c.execute(pt.update().where(pt.c.key == key).values(status="locked"))
            nk = f"{key[:5]}{int(key[5:]) + 1:02d}"
            await c.execute(pt.insert().values(id=nid(), tenant_id=tid, key=nk, reopen_log=[]))
    return {"batchId": g["batchId"], "lines": lines}


async def test_expected_payments_cover_every_lease(tid: str) -> None:
    """Rent leaves the bank on an expensed lease too, and in the month a lease ends early."""
    await setup(tid, period="2027-01")
    monthly = {**TERMS, "paymentRule": {**TERMS["paymentRule"], "amount": "1000", "frequency": "monthly", "timing": "advance"}}
    booked = await approved_lease(tid, monthly)
    expensed = await approved_lease(tid, {**monthly, "paymentRule": {**monthly["paymentRule"], "amount": "300"}})
    async with tenant_tx(tid) as c:
        vt = table("lease_versions")
        await c.execute(vt.update().where(vt.c.lease_id == expensed).values(assessment={**ASSESS, "exemption": "low_value"}))
        await c.execute(vt.insert().values(id=nid(), tenant_id=tid, lease_id=booked, n=2, status="approved", event="termination", effective_date=date(2027, 1, 20),
                                           reason="Left early", terms=monthly, assessment=ASSESS, rate={"value": "0.10", "source": "override", "reason": "x"},
                                           termination_penalty=Decimal("250"), comments=[], created_by=PREP))
    for lid in (booked, expensed):
        await run(calculate, "leases.calculate", tid, tenantId=tid, leaseId=lid, versionId=None, mode="books", requestedBy=REV)
    await close_period(tid, "2027-01", lock=False)
    async with tenant_tx(tid) as c:
        pt = table("lease_actual_payments")
        rows = (await c.execute(select(pt.c.lease_id, pt.c.date, pt.c.expected, pt.c.match).where(pt.c.tenant_id == tid).order_by(pt.c.date, pt.c.expected))).all()
    assert [tuple(r) for r in rows] == [
        (expensed, date(2027, 1, 1), Decimal("300.00"), "late"),
        (booked, date(2027, 1, 1), Decimal("1000.00"), "late"),
        (booked, date(2027, 1, 20), Decimal("250.00"), "late"),
    ]
    # generated again after one lease was paid and another was approved: the paid one stays, the new one is added
    later = await approved_lease(tid, {**monthly, "paymentRule": {**monthly["paymentRule"], "amount": "700"}})
    async with tenant_tx(tid) as c:
        await c.execute(pt.update().where(pt.c.lease_id == expensed).values(match="matched", reference="BANK-1"))
        cr = table("lease_close_runs")
        close = (await c.execute(select(cr).where(cr.c.tenant_id == tid))).first()
        steps = [{**s, "status": "done" if s["id"] == "matching" else s["status"]} for s in close.steps]
        await c.execute(cr.update().where(cr.c.id == close.id).values(steps=steps))
    await run(generate_journals, "leases.generate_journals", tid, tenantId=tid, closeRunId=close.id, requestedBy=PREP)
    async with tenant_tx(tid) as c:
        got = (await c.execute(select(pt.c.lease_id, pt.c.expected, pt.c.match).where(pt.c.tenant_id == tid))).all()
        steps = (await c.execute(select(cr.c.steps).where(cr.c.id == close.id))).scalar_one()
    assert sorted((r.lease_id, r.expected, r.match) for r in got) == sorted(
        [(expensed, Decimal("300.00"), "matched"), (booked, Decimal("1000.00"), "late"), (booked, Decimal("250.00"), "late"), (later, Decimal("700.00"), "late")]
    )
    assert next(s for s in steps if s["id"] == "matching")["status"] == "todo"


async def test_close_catch_up(tid: str) -> None:
    await setup(tid, period="2027-01")
    lid = await approved_lease(tid)
    for p in ("2027-01", "2027-02"):
        await close_period(tid, p, lock=True)
    # back-dated CPI effective in locked Feb → catch-up lines in March
    await start_event(
        tid, lid, {"event": "index", "effectiveDate": "2027-02-01", "newAmount": "11000", "reason": "late CPI"}
    )
    mar = await close_period(tid, "2027-03", lock=False)
    assert any(ln.catch_up for ln in mar["lines"])
    # regenerate replaces the draft batch
    async with tenant_tx(tid) as c:
        crt = table("lease_close_runs")
        cid = (await c.execute(select(crt.c.id).where(crt.c.period == "2027-03"))).scalar()
    g2 = await run(generate_journals, "leases.generate_journals", tid, tenantId=tid, closeRunId=cid, requestedBy=PREP)
    assert g2["batchId"] != mar["batchId"] and g2["expectedPayments"] == 0


async def test_reports(tid: str) -> None:
    await setup(tid)
    lid = await approved_lease(tid, {**TERMS, "paymentRule": {**TERMS["paymentRule"], "frequency": "monthly", "timing": "advance"}})
    pf = await run(
        report,
        "leases.report",
        tid,
        tenantId=tid,
        reportKind="portfolio",
        period="2027-06",
        leaseId=None,
        requestedBy=PREP,
    )
    ov = pf["data"]["overview"]
    assert Decimal(ov["liability"]) > 0 and Decimal(ov["current"]) + Decimal(ov["nonCurrent"]) == Decimal(
        ov["liability"]
    )
    # another period than today's: the 30 days after it
    assert (ov["due30"], ov["due30Count"], ov["due30First"]) == ("10000.00", 1, "2027-07-01")
    sch = await run(
        report,
        "leases.report",
        tid,
        tenantId=tid,
        reportKind="lease_schedule",
        period=None,
        leaseId=lid,
        requestedBy=PREP,
    )
    assert sch["data"]["monthly"] and sch["data"]["annual"][0]["month"].startswith("FY")
    for kind in ("roll_forward", "maturity", "current_split", "disclosure"):
        r = await run(
            report,
            "leases.report",
            tid,
            tenantId=tid,
            reportKind=kind,
            period="2027-06",
            leaseId=None,
            requestedBy=PREP,
        )
        assert r["fileId"]


async def test_import_mixed_rows(tid: str) -> None:
    await setup(tid)
    hdr = "lease_ref,name,asset_class,lessor,location,currency,commencement_date,end_date,payment_amount,frequency,timing,rent_free_months,escalation_pct,escalation_every_months,discount_rate_pct,initial_direct_costs,incentives,restoration_estimate,exemption"
    rows = [
        "IMP-1,Branch A,property,Vision City Estates,Kigali,USD,2027-01-01,2031-12-31,4500,monthly,advance,2,5,12,,0,0,0,none",
        "IMP-2,Fleet B,vehicles,Rwanda Motor Leasing,Kigali,USD,2027-02-01,2030-01-31,1850,monthly,arrears,0,,,0.145,0,0,0,none",
        "IMP-3,Bad dates,property,Akagera,Kigali,USD,45658,2030-01-31,1000,monthly,arrears,0,,,,0,0,0,none",
        "IMP-4,Not a currency,property,Akagera,Kigali,EURO,2027-01-01,2030-01-31,1000,monthly,arrears,0,,,,0,0,0,none",
        "IMP-6,Negative,equipment,Equip Ltd,Kigali,USD,2027-01-01,2028-12-31,-50,monthly,arrears,0,,,,0,0,0,none",
    ]
    raw = ("\n".join([hdr, *rows]) + "\n").encode()
    fid, bid, key = nid(), nid(), f"t/{tid}/lease-import/{nid()}/leases.csv"
    await put_bytes(key, raw, "text/csv")
    bt = table("lease_import_batches")
    async with tenant_tx(tid) as c:
        await c.execute(
            table("files").insert().values(id=fid, tenant_id=tid, purpose="lease-import", key=key, status="uploaded")
        )
        await c.execute(
            bt.insert().values(
                id=bid,
                tenant_id=tid,
                code="IMP-0001",
                file_name="leases.csv",
                sha256=hashlib.sha256(raw).hexdigest(),
                size=len(raw),
                status="parsing",
                headers=[],
                mapping={},
                template_version="LL-LEASES-1.0",
                created_by=PREP,
            )
        )
    p = await run(
        import_validate,
        "leases.import_validate",
        tid,
        tenantId=tid,
        batchId=bid,
        stage="parse",
        fileId=fid,
        requestedBy=PREP,
    )
    assert p["rows"] == 5
    async with tenant_tx(tid) as c:
        b = (await c.execute(select(bt).where(bt.c.id == bid))).first()
        assert b.status == "mapping" and b.mapping["lease_ref"] == "lease_ref"
        await c.execute(bt.update().where(bt.c.id == bid).values(status="validating"))
    v = await run(
        import_validate,
        "leases.import_validate",
        tid,
        tenantId=tid,
        batchId=bid,
        stage="validate",
        fileId=None,
        requestedBy=PREP,
    )
    assert v["errors"] >= 3 and v["warnings"] >= 1
    rt = table("lease_import_rows")
    async with tenant_tx(tid) as c:
        issues = [i for r in (await c.execute(select(rt.c.issues).where(rt.c.batch_id == bid))).scalars() for i in r]
        msgs = " ".join(i["message"] for i in issues)
        for s in ("Excel date number", "isn't a currency code", "isn't a positive amount", "looks like a decimal"):
            assert s in msgs, s
        await c.execute(bt.update().where(bt.c.id == bid).values(status="committing", committed_by=REV))
    r = await run(import_commit, "leases.import_commit", tid, tenantId=tid, batchId=bid, requestedBy=REV)
    assert r == {"created": 2, "updated": 0, "failed": 0, "skipped": 3}
    async with tenant_tx(tid) as c:
        assert (await c.execute(select(bt.c.status).where(bt.c.id == bid))).scalar() == "committed"
        vt = table("lease_versions")
        assert all((await c.execute(select(vt.c.calc_checks_ok).where(vt.c.tenant_id == tid))).scalars())


async def test_scheduled_jobs(tid: str) -> None:
    await setup(tid, period="2026-01")
    lid = await approved_lease(tid)
    # lease ends 2029-12-31 → expiry alert; open Jan 2026 period has ended → close alert
    assert (await run(alerts_data, "leases.alerts_data", "", asOf="2029-12-01"))["sent"] >= 2
    assert (await run(alerts_data, "leases.alerts_data", "", asOf="2029-12-02"))["sent"] == 0  # deduped
    await run(verify_books, "leases.verify_books", "")
    async with tenant_tx(tid) as c:
        await c.execute(
            table("lease_books")
            .update()
            .where(table("lease_books").c.lease_id == lid)
            .values(chain_checksum="tampered")
        )
    assert (await run(verify_books, "leases.verify_books", ""))["flagged"] == 1
    async with tenant_tx(tid) as c:
        assert (
            await c.execute(select(table("leases").c.verification_failed).where(table("leases").c.id == lid))
        ).scalar()


async def test_the_nightly_check_knows_the_fingerprint_of_ifrs_for_smes_books(tid: str) -> None:
    await setup(tid)
    lid = await approved_lease(tid)
    async with tenant_tx(tid) as c:
        await c.execute(table("lease_entities").update().where(table("lease_entities").c.tenant_id == tid).values(framework="SMES"))
    await run(calculate, "leases.calculate", tid, tenantId=tid, leaseId=lid, versionId=None, mode="books", requestedBy=REV)
    lt, bt = table("leases"), table("lease_books")

    async def failed() -> bool:
        await run(verify_books, "leases.verify_books", "")
        async with tenant_tx(tid) as c:
            return (await c.execute(select(lt.c.verification_failed).where(lt.c.id == lid))).scalar()

    assert not await failed()
    async with tenant_tx(tid) as c:
        await c.execute(bt.update().where(bt.c.lease_id == lid).values(chain_checksum="tampered"))
    assert await failed()


async def test_notes_for_a_period_leave_out_a_change_that_takes_effect_after_it(tid: str) -> None:
    from komputy_workers.leases.disclosures import notes
    from komputy_workers.leases.reports import portfolio

    await setup(tid)
    lid, vid = await approved_lease(tid), nid()

    async def tables() -> tuple[Any, Any]:
        async with tenant_tx(tid) as c:
            pack, p = await notes(c, tid, "2027-12"), await portfolio(c, tid, "2027-12")
        assert "weighted average rate" in str(pack["notes"])
        return pack["notes"], (p["totals"] if "totals" in p else {k: v for k, v in p.items() if k not in ("register", "leases")})

    before = await tables()
    async with tenant_tx(tid) as c:
        vt = table("lease_versions")
        v = (await c.execute(select(vt).where(vt.c.lease_id == lid))).first()
        terms = {**v.terms, "paymentRule": {**v.terms["paymentRule"], "amountSteps": [{"from": "2028-01-15", "amount": "90000"}]}}
        await c.execute(vt.insert().values(id=vid, tenant_id=tid, lease_id=lid, n=2, status="draft", event="modification", reason="More rent", effective_date=date(2028, 1, 15),
                                           terms=terms, assessment=v.assessment, rate={**v.rate, "value": "0.2"}, comments=[], created_by=PREP))
    await approve(tid, vid, lid)
    assert await tables() == before


async def test_an_sme_sublets_part_of_a_finance_lease_under_a_finance_lease(tid: str) -> None:
    """IFRS for SMEs 20.17-20.23: the share sublet leaves the asset, a receivable at the rate implicit in the sublease takes
    its place, the nightly check agrees, and the notes have the lessor's tables."""
    from komputy_workers.leases.disclosures import notes
    from komputy_workers.runtime.db import metadata

    await setup(tid)
    lid = await approved_lease(tid)
    async with tenant_tx(tid) as c:
        await c.execute(table("lease_entities").update().where(table("lease_entities").c.tenant_id == tid).values(framework="SMES"))
        await c.run_sync(lambda s: metadata.reflect(s, only=["lease_classifications"], extend_existing=True))
        await c.execute(metadata.tables["lease_classifications"].insert().values(
            lease_id=lid, tenant_id=tid, decision="finance", facts={"economicLifeYears": "2.5"}, rationale="Three years of a 2.5-year life is all of it", decided_by=REV))
    await run(calculate, "leases.calculate", tid, tenantId=tid, leaseId=lid, versionId=None, mode="books", requestedBy=REV)
    sub = {"sublessee": "Kiosk", "endDate": "2029-12-31", "amount": "5000", "frequency": "annual", "timing": "arrears", "share": "0.5"}
    ask = {"event": "sublease", "effectiveDate": "2028-01-01", "reason": "Half sublet", "sublease": sub}
    p = await run(event_preview, "leases.event_preview", tid, tenantId=tid, leaseId=lid, event=ask, requestedBy=PREP)
    assert "fair value" in p["errors"]["fairValue"]
    ask["sublease"] = {**sub, "fairValue": "9000"}
    p = await run(event_preview, "leases.event_preview", tid, tenantId=tid, leaseId=lid, event=ask, requestedBy=PREP)
    s = p["sublease"]
    assert (s["classification"], s["framework"], s["netInvestment"]) == ("finance", "SMES", "9000.00") and "20.5(c)" in s["basis"]
    assert Decimal(s["rouDerecognised"]) > 0 and Decimal(s["gain"]) == Decimal("9000") - Decimal(s["rouDerecognised"])
    await start_event(tid, lid, ask)
    await run(verify_books, "leases.verify_books", "")
    async with tenant_tx(tid) as c:
        b = (await c.execute(select(table("lease_books")).where(table("lease_books").c.lease_id == lid))).first()
        assert b.treatment == "capitalised" and not (await c.execute(select(table("leases").c.verification_failed).where(table("leases").c.id == lid))).scalar()
        v = (await c.execute(select(table("lease_versions")).where(table("lease_versions").c.lease_id == lid, table("lease_versions").c.n == 2))).first()
        pack = await notes(c, tid, "2028-12")
    rows = {r["month"]: r for r in b.rows}
    assert rows["2028-01"]["rouDerecognised"] == s["rouDerecognised"] and abs(v.calc_rou - (Decimal(rows["2027-12"]["rouClosing"]) - Decimal(s["rouDerecognised"]))) <= Decimal("0.01")
    assert rows["2029-12"]["subleaseNetInvestment"] == "0.00" and sum(Decimal(r["subleaseFinanceReceipts"]) for r in b.rows) == 10000
    note = {n["id"]: n for n in pack["notes"]}
    gross = {r["label"]: r["values"] for r in note["finance_subleases"]["tables"][0]["rows"]}
    assert gross["Total"] == ["5000.00", rows["2028-12"]["subleaseNetInvestment"]] and "15" not in gross  # one rent of 5,000 still to come
    assert "subleases" not in note and any("finance leases" in r["label"] for r in note["pl"]["tables"][0]["rows"])
    assert next(c for c in pack["checklist"] if c["item"] == "sme_finance_subleases")["status"] == "included"


async def test_an_sme_finance_sublease_gives_back_what_is_left_when_it_ends(tid: str) -> None:
    """20.17(b): the residual value is in the rate and the receivable, comes back onto the asset the day after the
    sublease ends, and the nightly check agrees."""
    from komputy_workers.leases.disclosures import notes
    from komputy_workers.runtime.db import metadata

    await setup(tid)
    lid = await approved_lease(tid)
    async with tenant_tx(tid) as c:
        await c.execute(table("lease_entities").update().where(table("lease_entities").c.tenant_id == tid).values(framework="SMES"))
        await c.run_sync(lambda s: metadata.reflect(s, only=["lease_classifications"], extend_existing=True))
        await c.execute(metadata.tables["lease_classifications"].insert().values(
            lease_id=lid, tenant_id=tid, decision="finance", facts={"economicLifeYears": "2.5"}, rationale="Three years of a 2.5-year life is all of it", decided_by=REV))
    await run(calculate, "leases.calculate", tid, tenantId=tid, leaseId=lid, versionId=None, mode="books", requestedBy=REV)
    sub = {"sublessee": "Kiosk", "endDate": "2028-12-31", "amount": "5000", "frequency": "annual", "timing": "arrears", "share": "0.5",
           "fairValue": "6000", "residualValue": "1500", "classification": "finance", "classificationReason": "They run it as their own"}
    ask = {"event": "sublease", "effectiveDate": "2028-01-01", "reason": "Half sublet for a year", "sublease": sub}
    p = await run(event_preview, "leases.event_preview", tid, tenantId=tid, leaseId=lid, event=ask, requestedBy=PREP)
    s = p["sublease"]
    assert (s["classification"], s["suggested"], s["residualValue"], s["netInvestment"]) == ("finance", "operating", "1500", "6000.00")
    await start_event(tid, lid, ask)
    await run(verify_books, "leases.verify_books", "")
    async with tenant_tx(tid) as c:
        b = (await c.execute(select(table("lease_books")).where(table("lease_books").c.lease_id == lid))).first()
        assert not (await c.execute(select(table("leases").c.verification_failed).where(table("leases").c.id == lid))).scalar()
        pack = await notes(c, tid, "2028-06")
    rows = {r["month"]: r for r in b.rows}
    assert rows["2028-12"]["subleaseNetInvestment"] == "1500.00" and rows["2029-01"]["subleaseReturned"] == "1500.00"
    assert rows["2029-12"]["rouClosing"] == "0.00" and Decimal(rows["2029-01"]["depreciation"]) > Decimal(rows["2028-12"]["depreciation"])
    t = {r["label"]: r["values"][0] for r in {n["id"]: n for n in pack["notes"]}["finance_subleases"]["tables"][1]["rows"]}
    assert t["Unguaranteed residual values (undiscounted)"] == "1500.00" and t["Gross investment"] == "6500.00"


async def test_an_expensed_leaseback_changes_is_sublet_and_goes_onto_the_balance_sheet(tid: str) -> None:
    """IFRS 16.6-7, 98-103: each change through the form's preview, its approval, the books and the notes."""
    from komputy_workers.leases.disclosures import notes

    await setup(tid)
    terms = {**TERMS, "endDate": "2027-12-31", "paymentRule": {**TERMS["paymentRule"], "amount": "2000", "frequency": "monthly"},
             "saleLeaseback": {"isSale": True, "carryingAmount": "100000", "fairValue": "180000", "proceeds": "190000"}}
    lid = await approved_lease(tid, terms, {**ASSESS, "exemption": "short_term", "exemptionRationale": "12 months"})
    bt, vt = table("lease_books"), table("lease_versions")

    async def change(ev: dict) -> dict:
        p = await run(event_preview, "leases.event_preview", tid, tenantId=tid, leaseId=lid, event={"reason": "Agreed", **ev}, requestedBy=PREP)
        assert p["ok"], p["errors"]
        d, vid = p["draft"], nid()
        async with tenant_tx(tid) as c:
            await c.execute(vt.insert().values(id=vid, tenant_id=tid, lease_id=lid, n=d["n"], status="draft", event=d["event"], reason=d["reason"], effective_date=date.fromisoformat(d["effectiveDate"]),
                                               terms=d["terms"], assessment=d["assessment"], rate=d["rate"], comments=[], created_by=PREP))
        r = await run(calculate, "leases.calculate", tid, tenantId=tid, leaseId=lid, versionId=vid, mode="version", requestedBy=PREP)
        assert r["checksOk"], r["errors"]
        await approve(tid, vid, lid, expensed=True)
        return p

    async def state(key: str) -> tuple[Any, dict, dict]:
        async with tenant_tx(tid) as c:
            b = (await c.execute(select(bt).where(bt.c.lease_id == lid))).first()
            pack = await notes(c, tid, key)
        t: dict[str, Decimal] = {}
        for j in b.journals:
            t[j["account"]] = t.get(j["account"], Decimal(0)) + Decimal(j["debit"]) - Decimal(j["credit"])
        assert sum(t.values()) == 0 and not t["slb_financing"] and not t.get("slb_deferred_gain")
        return b, t, {n["id"]: n for n in pack["notes"]}

    p = await change({"event": "modification", "effectiveDate": "2027-04-01", "newAmount": "2500"})
    assert Decimal(p["expense"]["after"]) - Decimal(p["expense"]["before"]) == 9 * 500
    b, t, _ = await state("2027-12")
    assert b.exempt and t["cash_payable"] == Decimal(190000 - 3 * 2000 - 9 * 2500)

    p = await change({"event": "sublease", "effectiveDate": "2027-05-01",
                      "sublease": {"sublessee": "Shop", "start": "2027-05-01", "endDate": "2027-10-31", "amount": "600", "frequency": "monthly", "timing": "arrears", "share": "0.5"}})
    assert p["sublease"]["classification"] == "operating"
    b, t, n = await state("2027-12")
    assert t["sublease_income"] == Decimal(-3600) and "Subleases" in str([x["title"] for x in n.values()])

    p = await change({"event": "term", "effectiveDate": "2027-07-01", "newEndDate": "2029-06-30"})
    assert p["draft"]["assessment"]["exemption"] == "none" and any(j["account"] == "slb_deferred_gain" for j in p["journals"])
    b, t, n = await state("2027-12")
    rows = {r["month"]: r for r in b.rows}
    assert not b.exempt and rows["2027-06"]["liabClosing"] == "0.00" < rows["2027-07"]["liabClosing"] and not t["lease_liability"]
    assert "until 2027-07-01, when it went onto the balance sheet" in n["slb"]["text"][0]
    pl = {r["label"]: r["values"][0] for r in n["pl"]["tables"][0]["rows"] if r["values"]}
    gain = next(v for k, v in pl.items() if "sale and leaseback" in k and "ain" in k)
    sold = [j for j in b.journals if j["account"] == "slb_gain"]
    assert Decimal(gain) == -Decimal(sold[0]["credit"])
    await run(verify_books, "leases.verify_books", "")
    async with tenant_tx(tid) as c:
        assert not (await c.execute(select(table("leases").c.verification_failed).where(table("leases").c.id == lid))).scalar()


async def _ended_by_event(tid: str, lid: str, ev: dict) -> dict:
    """The form's preview of a change, then its approval: what the change does, and the books after it."""
    p = await run(event_preview, "leases.event_preview", tid, tenantId=tid, leaseId=lid, event={"reason": "Agreed", **ev}, requestedBy=PREP)
    assert p["ok"], p["errors"]
    d, vid, vt = p["draft"], nid(), table("lease_versions")
    async with tenant_tx(tid) as c:
        await c.execute(vt.insert().values(id=vid, tenant_id=tid, lease_id=lid, n=d["n"], status="draft", event=d["event"], reason=d["reason"], effective_date=date.fromisoformat(d["effectiveDate"]),
                                           terms=d["terms"], assessment=d["assessment"], rate=d["rate"], comments=[], created_by=PREP,
                                           termination_penalty=Decimal(d["terminationPenalty"]) if d.get("terminationPenalty") else None))
    r = await run(calculate, "leases.calculate", tid, tenantId=tid, leaseId=lid, versionId=vid, mode="version", requestedBy=PREP)
    assert r["checksOk"], r["errors"]
    await approve(tid, vid, lid)
    return p


async def test_a_leaseback_that_was_not_a_sale_ends_early_and_the_buyer_keeps_the_asset(tid: str) -> None:
    """IFRS 16.103 with IFRS 9.3.3.1: the loan is extinguished, and the asset the buyer keeps is sold that day."""
    await setup(tid)
    lid = await approved_lease(tid, {**TERMS, "saleLeaseback": {"isSale": False, "carryingAmount": "0", "fairValue": "0", "proceeds": "25000"}})
    ev = {"event": "termination", "effectiveDate": "2028-06-01", "terminationPenalty": "1000"}
    p = await run(event_preview, "leases.event_preview", tid, tenantId=tid, leaseId=lid, event={"reason": "x", **ev}, requestedBy=PREP)
    assert "slbEnd" in p["errors"]  # what happened to the asset is asked
    p = await _ended_by_event(tid, lid, {**ev, "slbEnd": {"outcome": "sold", "carryingAmount": "8000"}})
    e = p["slbEnd"]
    assert e["outcome"] == "sold" and Decimal(e["gain"]) == Decimal(e["loan"]) - Decimal("1000") - Decimal("8000")
    async with tenant_tx(tid) as c:
        b = (await c.execute(select(table("lease_books")).where(table("lease_books").c.lease_id == lid))).first()
    t: dict[str, Decimal] = {}
    for j in b.journals:
        t[j["account"]] = t.get(j["account"], Decimal(0)) + Decimal(j["debit"]) - Decimal(j["credit"])
    assert sum(t.values()) == 0 and not t["slb_financing"] and t["slb_asset"] == Decimal("-8000")
    assert -t["slb_gain"] == Decimal(e["gain"]) and not t.get("modification_gain_loss")
    await run(verify_books, "leases.verify_books", "")
    async with tenant_tx(tid) as c:
        assert not (await c.execute(select(table("leases").c.verification_failed).where(table("leases").c.id == lid))).scalar()


async def test_an_sme_with_a_price_to_buy_the_asset_back_has_a_loan(tid: str) -> None:
    """IFRS for SMEs 23.51: the company keeps control, so the proceeds are a loan; the books, the nightly check and the
    notes all say so."""
    from komputy_workers.leases.disclosures import notes

    await setup(tid)
    async with tenant_tx(tid) as c:
        await c.execute(table("lease_entities").update().where(table("lease_entities").c.tenant_id == tid).values(framework="SMES"))
    lid = await approved_lease(tid, {**TERMS, "saleLeaseback": {"isSale": False, "carryingAmount": "0", "fairValue": "0", "proceeds": "25000", "repurchasePrice": "5000"}})
    async with tenant_tx(tid) as c:
        b = (await c.execute(select(table("lease_books")).where(table("lease_books").c.lease_id == lid))).first()
        pack = await notes(c, tid, "2027-12")
    assert b.classification["class"] == "financing" and b.treatment == "capitalised"
    assert Decimal(b.rows[-1]["slbClosing"]) == 0 and not any(j["account"] == "depreciation_expense" for j in b.journals)
    slb = next(n for n in pack["notes"] if n["id"] == "slb")
    assert "no sale is recognised" in slb["text"][0]
    await run(verify_books, "leases.verify_books", "")
    async with tenant_tx(tid) as c:
        assert not (await c.execute(select(table("leases").c.verification_failed).where(table("leases").c.id == lid))).scalar()


async def test_a_leaseback_that_was_not_a_sale_changes(tid: str) -> None:
    await setup(tid)
    lid = await approved_lease(tid, {**TERMS, "saleLeaseback": {"isSale": False, "carryingAmount": "0", "fairValue": "0", "proceeds": "25000"}})
    p = await run(event_preview, "leases.event_preview", tid, tenantId=tid, leaseId=lid, event={"event": "modification", "effectiveDate": "2028-06-01", "newAmount": "11000", "reason": "x"}, requestedBy=PREP)
    assert p["ok"] and p["segment"]["R0"] == "0.00" and Decimal(p["segment"]["gainLoss"]) < 0


async def test_a_finance_lease_that_becomes_operating_under_ifrs_for_smes(tid: str) -> None:
    """20.8: the books end the finance lease at the change, the nightly check agrees, a later change is an operating
    lease's, and the notes show both halves."""
    from komputy_workers.leases.disclosures import notes
    from komputy_workers.runtime.db import metadata

    await setup(tid)
    lid, vid = await approved_lease(tid), nid()
    vt, bt, lt = table("lease_versions"), table("lease_books"), table("leases")
    async with tenant_tx(tid) as c:
        await c.execute(table("lease_entities").update().where(table("lease_entities").c.tenant_id == tid).values(framework="SMES"))
        v = (await c.execute(select(vt).where(vt.c.lease_id == lid))).first()
        terms = {**v.terms, "endDate": "2028-12-31"}
        await c.execute(vt.insert().values(id=vid, tenant_id=tid, lease_id=lid, n=2, status="draft", event="modification", reason="Shorter", effective_date=date(2027, 7, 1),
                                           terms=terms, assessment=v.assessment, rate=v.rate, comments=[], created_by=PREP))
        await c.run_sync(lambda s: metadata.reflect(s, only=["lease_classifications"], extend_existing=True))
        await c.execute(metadata.tables["lease_classifications"].insert().values(
            lease_id=lid, tenant_id=tid, decision="finance", facts={"changeFrom": 2}, rationale="Given back early", decided_by=REV))
    await approve(tid, vid, lid)
    await run(verify_books, "leases.verify_books", "")
    async with tenant_tx(tid) as c:
        b = (await c.execute(select(bt).where(bt.c.lease_id == lid))).first()
        assert (b.treatment, b.exempt, b.classification["changeDate"]) == ("operating", False, "2027-07-01")
        rows = {r["month"]: r for r in b.rows}
        assert rows["2027-06"]["liabClosing"] != "0.00" and rows["2027-07"]["liabClosing"] == "0.00" and max(rows) == "2028-12"
        assert not (await c.execute(select(lt.c.verification_failed).where(lt.c.id == lid))).scalar()
        pack = await notes(c, tid, "2027-12")
        before = await notes(c, tid, "2027-06")
    note = {n["id"]: n for n in pack["notes"]}
    pl = {r["label"]: r["values"][0] for r in note["pl"]["tables"][0]["rows"]}
    assert pl["Operating lease payments recognised as an expense"] != "0.00" and pl["Depreciation of assets held under finance leases"] != "0.00"
    assert (pack["leases"], pack["exemptLeases"], before["leases"], before["exemptLeases"]) == (0, 1, 1, 0)
    assert note["operating"]["tables"][0]["rows"][-1]["values"] != ["0.00"]
