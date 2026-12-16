"""Intake jobs end to end (test Postgres + MinIO): template v2 parse -> approve -> commit with step rents, options, components."""

import hashlib

import pytest
from sqlalchemy import select

from komputy_workers.leases.intake.jobs import intake_check, intake_commit, intake_parse
from komputy_workers.leases.intake.sheets import template_v2
from komputy_workers.runtime.db import table, tenant_tx
from komputy_workers.runtime.storage import put_bytes
from tests.jobs.test_leases_jobs import PREP, nid, run, setup, tid  # noqa: F401 (fixture)

pytestmark = pytest.mark.integration


async def test_intake_sheet_parse_and_commit(tid: str) -> None:  # noqa: F811
    await setup(tid)
    raw = template_v2()
    fid, bid, key = nid(), nid(), f"t/{tid}/lease-intake/{nid()}/template.xlsx"
    await put_bytes(key, raw, "application/octet-stream")
    bt, rt = table("lease_import_batches"), table("lease_import_rows")
    sha = hashlib.sha256(raw).hexdigest()
    async with tenant_tx(tid) as c:
        await c.execute(table("files").insert().values(id=fid, tenant_id=tid, purpose="lease-intake", key=key, status="uploaded", filename="template.xlsx", sha256=sha, size=len(raw), content_type="application/pdf"))
        await c.execute(bt.insert().values(
            id=bid, tenant_id=tid, code="INT-0001", kind="sheet", file_name="template.xlsx", sha256=sha, size=len(raw), status="processing",
            headers=[], mapping={}, template_version="intake-2", created_by=PREP,
            files=[{"fileId": fid, "name": "template.xlsx", "size": len(raw), "contentType": "x", "sha256": sha}]))
    r = await run(intake_parse, "leases.intake_parse", tid, tenantId=tid, batchId=bid, stage="parse", requestedBy=PREP)
    assert r["items"] == 2
    async with tenant_tx(tid) as c:
        b = (await c.execute(select(bt).where(bt.c.id == bid))).first()
        assert b.status == "review" and b.sheets[0]["samples"]
        rows = {x.ref: x for x in (await c.execute(select(rt).where(rt.c.batch_id == bid))).all()}
        # template examples are RWF, the test entity is USD: the check asks for a review (it is translated at month-end), a user edit settles it
        assert rows["HQ-01"].status == "needs_review"
        for x in rows.values():
            f = dict(x.fields)
            f["currency"] = {"value": "USD", "source": "user"}
            await c.execute(rt.update().where(rt.c.id == x.id).values(fields=f))
    for x in rows.values():
        assert (await run(intake_check, "leases.intake_check", tid, tenantId=tid, batchId=bid, itemId=x.id))["status"] in ("ready", "needs_review")
    async with tenant_tx(tid) as c:
        await c.execute(rt.update().where(rt.c.batch_id == bid).values(status="approved"))
        await c.execute(bt.update().where(bt.c.id == bid).values(status="committing"))
    out = await run(intake_commit, "leases.intake_commit", tid, tenantId=tid, batchId=bid, itemIds=None, requestedBy=PREP)
    assert out["created"] == 2 and out["failed"] == 0, out
    async with tenant_tx(tid) as c:
        lt, vt = table("leases"), table("lease_versions")
        hq = (await c.execute(select(lt).where(lt.c.tenant_id == tid, lt.c.name == "Head office Kigali"))).first()
        assert hq.intake_source["batch"] == "INT-0001" and hq.cost_centre == "FIN"
        v = (await c.execute(select(vt).where(vt.c.lease_id == hq.id))).first()
        assert v.terms["paymentRule"]["amountSteps"] == [{"from": "2029-01-01", "amount": "4725000"}]
        assert v.terms["nonLeasePerPayment"] == "350000" and v.assessment["options"][0]["kind"] == "extension"
        assert v.attributes["deposit"] == "9000000" and v.calc_checks_ok
        n = lambda name: select(table(name).c.id).where(table(name).c.version_id == v.id)  # noqa: E731
        assert len((await c.execute(n("lease_payment_lines"))).all()) == 2
        assert len((await c.execute(n("lease_options"))).all()) == 1 and len((await c.execute(n("lease_components"))).all()) == 1
        assert (await c.execute(select(bt.c.status).where(bt.c.id == bid))).scalar() == "done"
