"""Intake jobs on the leases queue: parse (sheets), extract (contracts), check (after a user edit), commit (drafts).
A document that changes a lease already in Komputy becomes an item with action "amend" and lease_id the lease it changes;
the API records it as a lease event (it needs a reviewer), so commit here only creates new leases."""

import logging
import os
from types import SimpleNamespace
from typing import Any

from sqlalchemy import select

from komputy_workers.contracts import (
    LeasesIntakeCheckPayload,
    LeasesIntakeCommitPayload,
    LeasesIntakeExtractPayload,
    LeasesIntakeParsePayload,
)
from komputy_workers.leases.common import entity_of, notify, now
from komputy_workers.leases.intake import empty_arrays, is_amendment
from komputy_workers.leases.intake.amend import resolve, with_issues
from komputy_workers.leases.intake.checks import check
from komputy_workers.leases.intake.commit import commit_item
from komputy_workers.leases.intake.documents import CONVERT, PDF, media_type, pages
from komputy_workers.leases.intake.extract import UPLOAD, ExtractError, extract, to_markdown
from komputy_workers.leases.intake.form import read_form
from komputy_workers.leases.intake.sheets import (
    PRESETS,
    ai_mapping,
    auto_mapping,
    build_items,
    needs_assist,
    read_sheets,
)
from komputy_workers.runtime.db import metadata, table, tenant_tx
from komputy_workers.runtime.errors import UserFacingError
from komputy_workers.runtime.events import publish
from komputy_workers.runtime.registry import JobContext, job
from komputy_workers.runtime.storage import get_bytes

log = logging.getLogger(__name__)
BT, RT, FT = "lease_import_batches", "lease_import_rows", "files"
SHEET_EXT = (".xlsx", ".xlsm", ".csv")


async def _batch(conn: Any, tenant_id: str, batch_id: str) -> Any:
    t = table(BT)
    b = (await conn.execute(select(t).where(t.c.tenant_id == tenant_id, t.c.id == batch_id).with_for_update())).first()
    if b is None:
        raise UserFacingError("LEASE_NOT_FOUND", "Intake not found.")
    return b


async def _items(conn: Any, batch_id: str, ids: list[int] | None = None) -> list[Any]:
    if "waits_for" not in table(RT).c:  # column from migration 0017; a worker reflected before it re-reads the table
        await conn.run_sync(lambda c: metadata.reflect(c, only=[RT], extend_existing=True))
    t = table(RT)
    q = select(t).where(t.c.batch_id == batch_id).order_by(t.c.row)
    if ids is not None:
        q = q.where(t.c.id.in_(ids))
    return [SimpleNamespace(**m) for m in (await conn.execute(q)).mappings()]


async def ai_on(conn: Any, tenant_id: str) -> bool:
    """AI reading is on for every workspace unless the platform turned it off."""
    t = table("tenants")
    return not (await conn.execute(select(t.c.intake_ai_disabled).where(t.c.id == tenant_id))).scalar()


async def _file(conn: Any, tenant_id: str, file_id: str) -> Any:
    t = table(FT)
    return (await conn.execute(select(t).where(t.c.id == file_id, t.c.tenant_id == tenant_id))).first()


async def _set(conn: Any, tbl: str, id_: Any, **vals: Any) -> None:
    t = table(tbl)
    await conn.execute(t.update().where(t.c.id == id_).values(**vals))


async def _progress(conn: Any, b: Any) -> None:
    """Batch progress from item statuses; review once nothing is extracting."""
    rows = await _items(conn, b.id)
    left = sum(1 for r in rows if r.status == "extracting")
    done = len(rows) - left
    vals: dict[str, Any] = {"progress": round(done / len(rows) * 100) if rows else 100}
    if not left and b.status == "processing":
        vals["status"] = "review"
        await _link_siblings(conn, b, rows)
    await _set(conn, BT, b.id, **vals)


async def _link_siblings(conn: Any, b: Any, rows: list[Any]) -> None:
    """Once every file is read: an amendment that matched no existing lease may change a new lease in this upload."""
    for r in rows:
        if r.action != "amend" or r.lease_id or r.waits_for:
            continue
        _, more, waits = await resolve(conn, b.tenant_id, r.fields or {}, None, rows)
        if waits is None:
            continue
        kept = [i for i in (r.issues or []) if i.get("field") != "lease"]
        status = with_issues("ready" if not any(i.get("level") == "error" for i in kept) else "error", kept + more)
        await _set(conn, RT, r.id, waits_for=waits, issues=kept + more, status=status)


def _currency(ent: Any) -> str | None:
    return ent.currency if ent else None


# ─── Parse (sheet batches) ─────────────────────────────────────────────────


@job("leases.intake_parse")
async def intake_parse(p: LeasesIntakeParsePayload, ctx: JobContext) -> dict:
    async with tenant_tx(p.tenantId) as conn:
        b = await _batch(conn, p.tenantId, p.batchId)
        ent = await entity_of(conn, p.tenantId)
        ai = await ai_on(conn, p.tenantId)
        files = [(f, await _file(conn, p.tenantId, f["fileId"])) for f in b.files or []]
    sheet = next(((f, row) for f, row in files if f["name"].lower().endswith(SHEET_EXT) and row), None)
    try:
        if sheet is None:
            raise UserFacingError("LEASE_INVALID", "Upload a .xlsx or .csv file.")
        sheets = read_sheets(sheet[0]["name"], await get_bytes(sheet[1].key))
        if not sheets:
            raise UserFacingError("LEASE_INVALID", "The file has no data rows.")
        preset = PRESETS.get(b.preset or "") or next((x for x in (ent.intake_presets if ent else None) or [] if x.get("id") == b.preset), None)
        mapping = b.sheets if p.stage == "map" and b.sheets else auto_mapping(sheets, preset)
        if mapping is not b.sheets and ai and os.environ.get("CF_AI_TOKEN") and needs_assist(mapping):
            try:  # no column on the batch for usage and none per mapped column: the assist is logged only
                log.info("intake %s: AI mapping assist %s", b.code, await ai_mapping(sheets, mapping))
            except ExtractError:
                log.warning("intake %s: AI mapping assist failed", b.code, exc_info=True)
        data = dict(sheets)
        for m in mapping:  # first 5 values per header for the mapping step
            rows = data.get(m["sheet"]) or [[]]
            m["samples"] = {h.strip(): [r[j] for r in rows[1:6] if j < len(r)] for j, h in enumerate(rows[0])}
        items = build_items(sheets, mapping)
        if not items:
            raise UserFacingError("LEASE_INVALID", "No leases found. Check which sheet holds the leases.")
        if len(items) > 10_000:
            raise UserFacingError("LEASE_INVALID", "Up to 10,000 leases per file.")
    except UserFacingError as e:
        async with tenant_tx(p.tenantId) as conn:
            await _set(conn, BT, p.batchId, status="failed")
        await publish(p.tenantId, "leases.intake", {"code": b.code})
        raise e
    except Exception as e:
        async with tenant_tx(p.tenantId) as conn:
            await _set(conn, BT, p.batchId, status="failed")
        await publish(p.tenantId, "leases.intake", {"code": b.code})
        raise UserFacingError("LEASE_INVALID", "The file couldn't be read. Upload a .xlsx or .csv file.") from e
    docs = {f["name"].lower(): f for f, _row in files if not f["name"].lower().endswith(SHEET_EXT)}
    refs: dict[str, int] = {}
    for it in items:
        refs[it["ref"].lower()] = refs.get(it["ref"].lower(), 0) + 1
    errors = 0
    async with tenant_tx(p.tenantId) as conn:
        rt = table(RT)
        await conn.execute(rt.delete().where(rt.c.batch_id == b.id))  # idempotent: remap rebuilds every item
        out = []
        for i, it in enumerate(items):
            issues, status = check(it["fields"], it["arrays"], None, _currency(ent))
            if refs[it["ref"].lower()] > 1:
                issues.append({"field": "lease_ref", "level": "error", "message": "Duplicate reference in this file."})
                status = "error"
            errors += status == "error"
            doc = docs.get((it["file_name"] or "").lower()) or next((f for n, f in docs.items() if it["ref"].lower() in n), None)
            out.append({
                "tenant_id": b.tenant_id, "batch_id": b.id, "row": i + 1, "ref": it["ref"], "name": it["name"], "values": it["attributes"],
                "issues": issues, "action": "create", "status": status, "fields": it["fields"], "arrays": it["arrays"],
                "document_id": doc["fileId"] if doc else None, "file_name": doc["name"] if doc else None,
            })
        for i in range(0, len(out), 500):
            await conn.execute(rt.insert(), out[i : i + 500])
        await _set(conn, BT, b.id, sheets=mapping, status="review", progress=100, headers=[m["sheet"] for m in mapping])
    await publish(p.tenantId, "leases.intake", {"code": b.code})
    return {"items": len(items), "errors": errors}


# ─── Extract (contracts) ───────────────────────────────────────────────────


async def read_document(name: str, raw: bytes, ent: Any, ai: bool = True) -> tuple[list[tuple[dict, dict]], dict, list[str], bool]:
    """(leases, usage meta, text per page, read from a scan). Komputy form: exact, no AI. Text formats send text to the AI,
    images and scans go as images; .doc/.odt/.rtf/.xls are turned into text first."""
    mt = media_type(name)
    if not mt:
        raise ExtractError(UPLOAD)
    form = read_form(raw) if mt == PDF else None
    if form:
        return [form], {}, pages(name, raw), False
    if not ai:
        raise ExtractError("Reading contracts with AI is turned off for this workspace. Contact Komputy support to turn it back on.")
    text = await to_markdown(name, raw) if mt in CONVERT.values() else pages(name, raw)
    # getattr: intake_fallback arrives with an API migration, the worker runs before and after it
    res = await extract(name, raw, text, getattr(ent, "intake_model", None) or "qwen", bool(getattr(ent, "intake_fallback", False)))
    if not res["leases"]:
        raise ExtractError("No lease terms were found in this file.")
    return res["leases"], {k: res[k] for k in ("model", "tokens", "cost")}, text, not any(t.strip() for t in text)


@job("leases.intake_extract")
async def intake_extract(p: LeasesIntakeExtractPayload, ctx: JobContext) -> dict:
    async with tenant_tx(p.tenantId) as conn:
        b = await _batch(conn, p.tenantId, p.batchId)
        [r] = await _items(conn, b.id, [p.itemId]) or [None]
        if r is None or r.status != "extracting" or b.status == "cancelled":
            return {"leases": 0}
        ent = await entity_of(conn, p.tenantId)
        ai = await ai_on(conn, p.tenantId)
        f = await _file(conn, p.tenantId, r.document_id)
    leases: list[tuple[dict, dict]] = []
    meta: dict[str, Any] = {}
    message = None
    text: list[str] = []
    scan = False
    try:
        leases, meta, text, scan = await read_document(r.file_name or "", await get_bytes(f.key), ent, ai)
    except ExtractError as e:
        message = str(e)
    joined = "\n".join(text) if any(t.strip() for t in text) else None  # scans have no text layer: quotes can't be verified there
    async with tenant_tx(p.tenantId) as conn:
        b = await _batch(conn, p.tenantId, p.batchId)
        if message:
            await _set(conn, RT, r.id, status="error", message=message, fields={}, arrays=empty_arrays(), issues=[])
        rt = table(RT)
        last = max((x.row for x in await _items(conn, b.id)), default=0)
        for i, (fields, arrays) in enumerate(leases):
            issues, status = check(fields, arrays, joined, _currency(ent), scan)
            action, target = "create", None
            if is_amendment(fields):
                action = "amend"
                target, more, _ = await resolve(conn, p.tenantId, fields, None)
                issues, status = issues + more, with_issues(status, more)
            ref = (fields.get("lease_ref") or {}).get("value") or (fields.get("amends_ref") or {}).get("value") or (r.file_name or "").rsplit(".", 1)[0]
            name = (fields.get("name") or {}).get("value") or (fields.get("change_summary") or {}).get("value") or ref
            vals = {"ref": ref[:200], "name": name[:200], "fields": fields, "arrays": arrays, "issues": issues, "status": status, "message": None,
                    "action": action, "lease_id": target, **meta}
            if i == 0:
                await _set(conn, RT, r.id, **vals)
            else:  # a schedule or master agreement: one item per lease, same document
                last += 1
                await conn.execute(rt.insert().values(
                    tenant_id=b.tenant_id, batch_id=b.id, row=last, values={}, document_id=r.document_id, file_name=r.file_name, **vals))
        await _progress(conn, b)
    await publish(p.tenantId, "leases.intake", {"code": b.code})
    return {"leases": len(leases)}


# ─── Check (after a user edit) ─────────────────────────────────────────────


@job("leases.intake_check")
async def intake_check(p: LeasesIntakeCheckPayload, ctx: JobContext) -> dict:
    async with tenant_tx(p.tenantId) as conn:
        b = await _batch(conn, p.tenantId, p.batchId)
        [r] = await _items(conn, b.id, [p.itemId]) or [None]
        if r is None:
            raise UserFacingError("LEASE_NOT_FOUND", "Item not found.")
        ent = await entity_of(conn, p.tenantId)
        fields, arrays = r.fields or {}, {**empty_arrays(), **(r.arrays or {})}
        issues, status = check(fields, arrays, None, _currency(ent))
        action, target, waits = "create", None, None
        if is_amendment(fields):  # the user can turn an item into a change (and pick the lease), or back
            action = "amend"
            chosen = r.lease_id if r.action == "amend" else None
            siblings = None if chosen else [x for x in await _items(conn, b.id) if x.id != r.id]
            target, more, waits = await resolve(conn, p.tenantId, fields, chosen, siblings)
            issues, status = issues + more, with_issues(status, more)
        ref = (fields.get("lease_ref") or {}).get("value") or r.ref
        await _set(conn, RT, r.id, fields=fields, arrays=arrays, issues=issues, status=status, ref=ref, name=(fields.get("name") or {}).get("value") or r.name,
                   action=action, lease_id=target, waits_for=waits)
    return {"status": status}


# ─── Commit ────────────────────────────────────────────────────────────────


@job("leases.intake_commit")
async def intake_commit(p: LeasesIntakeCommitPayload, ctx: JobContext) -> dict:
    async with tenant_tx(p.tenantId) as conn:
        b = await _batch(conn, p.tenantId, p.batchId)
        rows = [r for r in await _items(conn, b.id, p.itemIds) if r.status == "approved" and r.action != "amend"]
    created, failed, ids = 0, 0, []
    for r in rows:
        async with tenant_tx(p.tenantId) as conn:
            f = await _file(conn, p.tenantId, r.document_id) if r.document_id else None
            try:
                async with conn.begin_nested():  # one lease = one savepoint
                    lid, code = await commit_item(conn, b, r, f)
                await _set(conn, RT, r.id, status="created", lease_id=lid, outcome="created", outcome_message=code, message=None)
                rt = table(RT)  # an amendment in this upload that changes this lease now points at it
                await conn.execute(rt.update().where(rt.c.batch_id == b.id, rt.c.waits_for == r.id, rt.c.action == "amend").values(lease_id=lid))
                created += 1
                ids.append(lid)
            except Exception as exc:
                await _set(conn, RT, r.id, outcome="failed", message=str(exc)[:500])
                failed += 1
    async with tenant_tx(p.tenantId) as conn:
        b = await _batch(conn, p.tenantId, p.batchId)
        if p.itemIds is None:
            await _set(conn, BT, b.id, status="done", progress=100, committed_at=now())
            await notify(conn, b.tenant_id, b.created_by, f"Intake {b.code} finished", f"{created} drafts created, {failed} failed", f"/leases/add?batch={b.code}")
    await publish(p.tenantId, "leases.intake", {"code": b.code})
    return {"created": created, "failed": failed, "leaseIds": ids}
