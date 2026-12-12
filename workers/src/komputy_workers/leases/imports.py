"""Lease import file processing (I = komputy_server apps/leases/imports.py): parse, validate, commit."""

import csv
import io
from datetime import date, datetime
from decimal import Decimal, InvalidOperation
from types import SimpleNamespace
from typing import Any

from sqlalchemy import func, select

from komputy_workers.contracts import LeasesImportCommitPayload, LeasesImportValidatePayload
from komputy_workers.leases.common import (
    chain_of,
    checksum,
    curve_rate,
    day_count,
    entity_of,
    in_force,
    invalid,
    locked_keys,
    new_id,
    notify,
    now,
    segment_inputs,
    setup_versions,
    term_years,
    validate_version,
    version_ns,
)
from komputy_workers.leases.domain.dates import is_iso_date
from komputy_workers.leases.domain.engine import ENGINE_VERSION, compute
from komputy_workers.runtime.db import table, tenant_tx
from komputy_workers.runtime.errors import UserFacingError
from komputy_workers.runtime.events import publish
from komputy_workers.runtime.registry import JobContext, job
from komputy_workers.runtime.storage import get_bytes

COLUMNS = [
    ("lease_ref", "Lease reference", True),
    ("name", "Lease name", True),
    ("asset_class", "Asset class", True),
    ("lessor", "Lessor", True),
    ("location", "Location", False),
    ("currency", "Currency", True),
    ("commencement_date", "Commencement date", True),
    ("end_date", "End date", True),
    ("payment_amount", "Payment amount", True),
    ("frequency", "Frequency", True),
    ("timing", "Timing", True),
    ("rent_free_months", "Rent free months", False),
    ("escalation_pct", "Escalation %", False),
    ("escalation_every_months", "Escalation every (months)", False),
    ("discount_rate_pct", "Discount rate %", False),
    ("initial_direct_costs", "Initial direct costs", False),
    ("incentives", "Incentives received", False),
    ("restoration_estimate", "Restoration estimate", False),
    ("exemption", "Exemption", False),
]
MAX_ROWS, CHUNK = 10_000, 100


def parse_file(name: str, raw: bytes) -> list[list[str]]:
    """I:130-156."""
    if name.lower().endswith((".xlsx", ".xlsm")):
        from openpyxl import load_workbook

        wb = load_workbook(io.BytesIO(raw), read_only=True, data_only=True)
        ws = wb.worksheets[0]
        rows = []
        for r in ws.iter_rows(values_only=True):
            vals = [
                ""
                if v is None
                else (
                    v.date().isoformat()
                    if isinstance(v, datetime)
                    else v.isoformat()
                    if isinstance(v, date)
                    else str(v)
                )
                for v in r
            ]
            if any(x.strip() for x in vals):
                rows.append(vals)
        return rows
    if name.lower().endswith(".csv"):
        text = raw.decode("utf-8-sig", errors="replace")
        return [r for r in csv.reader(io.StringIO(text)) if any(x.strip() for x in r)]
    raise invalid("Upload a .csv or .xlsx file.")


def _norm(x: str) -> str:
    return "".join(ch for ch in x.lower() if ch.isalnum())


def _dec(s: str) -> Decimal | None:
    try:
        return Decimal(s.replace(",", "").strip())
    except (InvalidOperation, AttributeError):
        return None


def _getter(mapping: dict[str, str], values: dict[str, str]):
    return lambda k: (values.get(mapping.get(k) or "", "") or "").strip()


async def _batch(conn: Any, tenant_id: str, batch_id: str) -> Any:
    t = table("lease_import_batches")
    b = (await conn.execute(select(t).where(t.c.tenant_id == tenant_id, t.c.id == batch_id).with_for_update())).first()
    if b is None:
        raise UserFacingError("LEASE_NOT_FOUND", "Import not found.")
    return b


async def _rows(conn: Any, batch_id: str) -> list[Any]:
    t = table("lease_import_rows")
    # namespaces: Row would shadow the `values` / `row` columns with tuple API names
    res = await conn.execute(select(t).where(t.c.batch_id == batch_id).order_by(t.c.row))
    return [SimpleNamespace(**m) for m in res.mappings()]


async def _set_batch(conn: Any, batch_id: str, **vals: Any) -> None:
    t = table("lease_import_batches")
    await conn.execute(t.update().where(t.c.id == batch_id).values(**vals))


# ─── Parse (I:182-224) ─────────────────────────────────────────────────────


async def _parse(p: LeasesImportValidatePayload) -> dict:
    async with tenant_tx(p.tenantId) as conn:
        b = await _batch(conn, p.tenantId, p.batchId)
        ft = table("files")
        f = (await conn.execute(select(ft).where(ft.c.id == p.fileId, ft.c.tenant_id == p.tenantId))).first()
        if f is None:
            raise UserFacingError("LEASE_NOT_FOUND", "Upload not found.")
        key, name = f.key, b.file_name
    try:
        rows = parse_file(name, await get_bytes(key))
        if len(rows) < 2:
            raise invalid("The file has no data rows.")
        if len(rows) > MAX_ROWS + 1:
            raise invalid("Up to 10,000 leases per file.")
    except UserFacingError:
        async with tenant_tx(p.tenantId) as conn:
            await _set_batch(conn, p.batchId, status="failed")
        raise
    except Exception as e:  # unreadable workbook: same outcome as a bad upload
        async with tenant_tx(p.tenantId) as conn:
            await _set_batch(conn, p.batchId, status="failed")
        raise invalid("The file couldn't be read. Upload a .csv or .xlsx file.") from e
    headers = [h.strip() for h in rows[0]]
    async with tenant_tx(p.tenantId) as conn:
        e = await entity_of(conn, p.tenantId)
        mapping = dict((e.import_mapping if e else None) or {})
        for k, label, _ in COLUMNS:
            hit = next((h for h in headers if _norm(h) in (_norm(k), _norm(label))), None)
            if hit:
                mapping[k] = hit
            elif mapping.get(k) not in headers:
                mapping.pop(k, None)
        rt = table("lease_import_rows")
        await conn.execute(rt.delete().where(rt.c.batch_id == p.batchId))  # idempotent on retry
        await conn.execute(
            rt.insert(),
            [
                {
                    "tenant_id": p.tenantId,
                    "batch_id": p.batchId,
                    "row": i + 2,
                    "values": {h: (r[j].strip() if j < len(r) else "") for j, h in enumerate(headers)},
                    "issues": [],
                    "action": "create",
                }
                for i, r in enumerate(rows[1:])
            ],
        )
        await _set_batch(conn, p.batchId, headers=headers, mapping=mapping, status="mapping", progress=0)
    await publish(p.tenantId, "leases.import.parsed", {"batchId": p.batchId})
    return {"rows": len(rows) - 1, "errors": 0, "warnings": 0}


# ─── Validate (I:272-379, 538-558) ─────────────────────────────────────────


async def _validate_rows(conn: Any, b: Any, rows: list[Any], refs: dict[str, int]) -> None:
    locked = await locked_keys(conn, b.tenant_id)
    lt, vt, rt = table("leases"), table("lease_versions"), table("lease_import_rows")
    leases = list((await conn.execute(select(lt).where(lt.c.tenant_id == b.tenant_id))).all())
    for r in rows:
        issues: list[dict[str, Any]] = []
        v = _getter(b.mapping, r.values)

        def err(c: str, msg: str, r: Any = r, issues: list = issues) -> None:
            issues.append({"row": r.row, "column": c, "severity": "error", "message": msg})

        def warn(c: str, msg: str, r: Any = r, issues: list = issues) -> None:
            issues.append({"row": r.row, "column": c, "severity": "warning", "message": msg})

        ref, name, action, lease_id = v("lease_ref"), v("name"), "create", None
        for key, label, req in COLUMNS:
            if req and not v(key):
                err(key, f"{label} is required.")
        if ref and refs.get(ref.lower(), 0) > 1:
            err("lease_ref", "Duplicate reference in this file.")
        cls = v("asset_class").lower()
        if cls and cls not in ("property", "vehicles", "equipment", "it", "land"):
            err("asset_class", f'Unknown asset class "{cls}". Use property, vehicles, equipment, it or land.')
        cur = v("currency").upper()
        if cur and not (len(cur) == 3 and cur.isalpha()):  # another currency is fine: it is translated at month-end (IAS 21)
            err("currency", f'"{cur}" isn\'t a currency code. Use three letters, like USD.')
        cd, ed = v("commencement_date"), v("end_date")
        if cd and not is_iso_date(cd):
            err(
                "commencement_date",
                f"Looks like an Excel date number ({cd}). Format the column as YYYY-MM-DD."
                if cd.isdigit()
                else f'"{cd}" isn\'t a valid date. Use YYYY-MM-DD.',
            )
        if ed and not is_iso_date(ed):
            err("end_date", f'"{ed}" isn\'t a valid date. Use YYYY-MM-DD.')
        if is_iso_date(cd) and is_iso_date(ed) and ed <= cd:
            err("end_date", "End date must be after commencement.")
        if is_iso_date(cd) and cd[:7] in locked:
            warn("commencement_date", "Commences in a locked period: entries will post as catch ups.")
        amt = _dec(v("payment_amount"))
        if v("payment_amount") and (amt is None or amt <= 0):
            err("payment_amount", f'"{v("payment_amount")}" isn\'t a positive amount.')
        if v("frequency") and v("frequency").lower() not in ("monthly", "quarterly", "semiannual", "annual"):
            err("frequency", "Use monthly, quarterly, semiannual or annual.")
        if v("timing") and v("timing").lower() not in ("advance", "arrears"):
            err("timing", "Use advance or arrears.")
        for k in ("rent_free_months", "escalation_every_months"):
            if v(k) and not v(k).isdigit():
                err(k, "Use a whole number of months.")
        for k in ("escalation_pct", "initial_direct_costs", "incentives", "restoration_estimate"):
            if v(k) and ((n := _dec(v(k))) is None or n < 0):
                err(k, f'"{v(k)}" isn\'t a valid number.')
        rate = v("discount_rate_pct")
        if rate:
            rd = _dec(rate)
            if rd is None:
                err("discount_rate_pct", f'"{rate}" isn\'t a number.')
            elif 0 < rd < 1:
                warn(
                    "discount_rate_pct",
                    f"{rate} looks like a decimal. Rates are percentages, so it will be read as {rate}%: did you mean {rd * 100}%?",
                )
            elif rd <= 0 or rd > 40:
                err("discount_rate_pct", "Rate must be between 0% and 40%.")
        else:
            warn("discount_rate_pct", "No rate given: the discount rate curve will be used.")
        ex = v("exemption").lower()
        if ex and ex not in ("none", "short_term", "low_value"):
            err("exemption", "Use none, short_term or low_value.")
        existing = next(
            (lz for lz in leases if lz.code.lower() == ref.lower() or (name and lz.name.lower() == name.lower())),
            None,
        )
        if existing:
            approved = (
                await conn.execute(
                    select(vt.c.id).where(vt.c.lease_id == existing.id, vt.c.status == "approved").limit(1)
                )
            ).first()
            if approved:
                err(
                    "lease_ref",
                    f"Already on the books as {existing.code}. Record changes as an event on the lease instead.",
                )
            else:
                action, lease_id = "update", existing.id
                warn("lease_ref", f"Updates draft {existing.code}.")
        if any(i["severity"] == "error" for i in issues):
            action = "skip"
        await conn.execute(
            rt.update()
            .where(rt.c.id == r.id)
            .values(ref=ref, name=name, action=action, lease_id=lease_id, issues=issues)
        )


async def _validate(p: LeasesImportValidatePayload) -> dict:
    async with tenant_tx(p.tenantId) as conn:
        b = await _batch(conn, p.tenantId, p.batchId)
        if b.status != "validating":
            return {"rows": 0, "errors": 0, "warnings": 0}
        rows = await _rows(conn, b.id)
    refs: dict[str, int] = {}
    for r in rows:
        k = _getter(b.mapping, r.values)("lease_ref").lower()
        refs[k] = refs.get(k, 0) + 1
    for i in range(0, len(rows), CHUNK):  # progress is committed after each chunk
        async with tenant_tx(p.tenantId) as conn:
            await _validate_rows(conn, b, rows[i : i + CHUNK], refs)
            await _set_batch(conn, b.id, progress=round(min(len(rows), i + CHUNK) / len(rows) * 100))
        await publish(p.tenantId, "leases.import.progress", {"batchId": b.id})
    async with tenant_tx(p.tenantId) as conn:
        await _set_batch(conn, b.id, status="validated", progress=100)
        await notify(
            conn,
            b.tenant_id,
            b.created_by,
            f"Import {b.code} is validated",
            f"{b.file_name}: review results and commit",
            f"/leases/imports/{b.code}",
        )
        issues = [i for r in await _rows(conn, b.id) for i in r.issues]
    await publish(p.tenantId, "leases.import.validated", {"batchId": b.id})
    return {
        "rows": len(rows),
        "errors": sum(1 for i in issues if i["severity"] == "error"),
        "warnings": sum(1 for i in issues if i["severity"] == "warning"),
    }


@job("leases.import_validate")
async def import_validate(payload: LeasesImportValidatePayload, ctx: JobContext) -> dict:
    try:
        return await (_parse(payload) if payload.stage == "parse" else _validate(payload))
    except UserFacingError:
        raise
    except Exception:
        if payload.stage == "validate":  # I:595-601: a crash leaves the batch failed, not stuck
            async with tenant_tx(payload.tenantId) as conn:
                await _set_batch(conn, payload.batchId, status="failed")
        raise


# ─── Commit (I:382-519, 559-594) ───────────────────────────────────────────


async def _commit_row(conn: Any, b: Any, r: Any, shape: Any = None) -> tuple[str, str]:
    """Creates / replaces one draft. Returns (lease id, code); raises ValueError for a row-level failure.
    shape(terms, assessment) lets intake add step rents, options and components before validation."""
    v = _getter(b.mapping, r.values)
    et, ct, lt, vt = table("lease_entities"), table("lease_counterparties"), table("leases"), table("lease_versions")
    ent = await entity_of(conn, b.tenant_id, lock=True)
    cp_name = v("lessor")
    cp_id = (
        await conn.execute(
            select(ct.c.id).where(ct.c.tenant_id == b.tenant_id, func.lower(ct.c.name) == cp_name.lower())
        )
    ).scalar()
    if cp_id is None:
        cp_id = new_id()
        await conn.execute(ct.insert().values(id=cp_id, tenant_id=b.tenant_id, name=cp_name))
    cd, ed = v("commencement_date"), v("end_date")
    ex = v("exemption").lower() or "none"
    rate_pct = v("discount_rate_pct")
    if rate_pct:
        rate = {"value": str(Decimal(rate_pct) / 100), "source": "override", "reason": "Rate supplied in import file"}
    else:
        curve = in_force(await setup_versions(conn, b.tenant_id, "curves"), cd)
        yrs = term_years(cd, ed)
        rate = {
            "value": curve_rate(curve, ent.currency, yrs) or "",
            "source": "curve",
            "curveVersion": curve.version if curve else None,
            "termYears": yrs,
        }
    terms = {
        "commencementDate": cd,
        "endDate": ed,
        "manualLines": [],
        "nonLeasePerPayment": "0",
        "separateNonLease": True,
        "prepaidBeforeCommencement": "0",
        "initialDirectCosts": str(_dec(v("initial_direct_costs")) or 0),
        "incentivesReceived": str(_dec(v("incentives")) or 0),
        "restorationEstimate": str(_dec(v("restoration_estimate")) or 0),
        "paymentRule": {
            "amount": str(_dec(v("payment_amount"))),
            "frequency": v("frequency").lower(),
            "timing": v("timing").lower(),
            "rentFreeMonths": int(v("rent_free_months") or 0),
            "escalation": {
                "type": "fixed_pct",
                "pct": str(Decimal(v("escalation_pct")) / 100),
                "everyMonths": int(v("escalation_every_months") or 12),
            }
            if v("escalation_pct")
            else {"type": "none"},
        },
    }
    assessment = {
        "identifiedAsset": True,
        "rightToControl": True,
        "exemption": ex,
        "exemptionRationale": "" if ex == "none" else "Per import file: confirm in review",
        "options": [],
        "purchaseOption": {"exists": False, "reasonablyCertain": None, "rationale": ""},
        "termRationale": "Non cancellable term per contract (import).",
    }
    if shape:
        shape(terms, assessment)
    if r.action == "update" and r.lease_id:
        lease = (await conn.execute(select(lt).where(lt.c.id == r.lease_id, lt.c.tenant_id == b.tenant_id))).first()
        if lease is None:
            raise ValueError("Draft no longer exists.")
        vs = list((await conn.execute(select(vt).where(vt.c.lease_id == lease.id))).all())
        if chain_of(vs):
            raise ValueError("Lease was approved meanwhile: record an event instead.")
        await conn.execute(vt.delete().where(vt.c.lease_id == lease.id))
        await conn.execute(
            lt.update()
            .where(lt.c.id == lease.id)
            .values(rev=lt.c.rev + 1, updated_at=now(), name=r.name or lease.name, counterparty_id=cp_id)
        )
        lease = (await conn.execute(select(lt).where(lt.c.id == lease.id))).first()
    else:
        seq = ent.lease_seq + 1
        await conn.execute(et.update().where(et.c.id == ent.id).values(lease_seq=seq))
        lid = new_id()
        await conn.execute(
            lt.insert().values(
                id=lid,
                tenant_id=b.tenant_id,
                code=f"L-{seq:04d}",
                name=v("name"),
                asset_class=v("asset_class").lower(),
                counterparty_id=cp_id,
                entity_id=ent.id,
                location=v("location"),
                currency=v("currency").upper() or ent.currency,
                owner_id=b.created_by,
                cost_centre=v("cost_centre"),
                wizard_step=4,
                rev=1,
                import_batch_id=b.id,
            )
        )
        lease = (await conn.execute(select(lt).where(lt.c.id == lid))).first()
    ver = version_ns(
        n=1,
        event="initial",
        effective_date=date.fromisoformat(cd),
        reason=f"Imported from {b.file_name}",
        terms=terms,
        assessment=assessment,
        rate=rate,
    )
    errs = await validate_version(conn, lease, ver, [])
    if errs:
        raise ValueError(next(iter(errs.values())))
    dc = await day_count(conn, b.tenant_id)
    if ex == "none":
        c = compute(segment_inputs([ver]), dc)
        if not c.ok:
            raise ValueError("Integrity checks failed for this lease.")
        liab, rou = c.segments[0].L0.quantize(Decimal("0.01")), c.segments[0].R0.quantize(Decimal("0.01"))
    else:
        liab = rou = Decimal(0)
    await conn.execute(
        vt.insert().values(
            id=new_id(),
            tenant_id=b.tenant_id,
            lease_id=lease.id,
            n=1,
            status="draft",
            event="initial",
            effective_date=ver.effective_date,
            reason=ver.reason,
            terms=terms,
            assessment=assessment,
            rate=rate,
            comments=[],
            created_by=b.created_by,
            calc_liability=liab,
            calc_rou=rou,
            calc_checks_ok=True,
            calc_at=now(),
            engine_version=ENGINE_VERSION,
            input_checksum=checksum({"inputs": segment_inputs([ver]), "dayCount": dc}),
        )
    )
    return lease.id, lease.code


@job("leases.import_commit")
async def import_commit(payload: LeasesImportCommitPayload, ctx: JobContext) -> dict:
    rt = table("lease_import_rows")
    async with tenant_tx(payload.tenantId) as conn:
        b = await _batch(conn, payload.tenantId, payload.batchId)
        if b.status != "committing":
            return {"created": 0, "updated": 0, "failed": 0, "skipped": 0}
        rows = await _rows(conn, b.id)
    outcomes = {r.id: r.outcome for r in rows}
    try:
        for i in range(0, len(rows), CHUNK):  # progress is committed after each chunk
            async with tenant_tx(payload.tenantId) as conn:
                for r in rows[i : i + CHUNK]:
                    vals: dict[str, Any] = {}
                    if r.action == "skip":
                        vals = {"outcome": "skipped"}
                    elif not (b.retry_only and r.outcome != "failed") and r.outcome not in ("created", "updated"):
                        try:
                            async with conn.begin_nested():  # one lease = one savepoint
                                lid, code = await _commit_row(conn, b, r)
                            out = "updated" if r.action == "update" else "created"
                            vals = {"lease_id": lid, "outcome": out, "outcome_message": code}
                        except Exception as exc:
                            vals = {"outcome": "failed", "outcome_message": str(exc)[:500]}
                    if vals:
                        outcomes[r.id] = vals["outcome"]
                        await conn.execute(rt.update().where(rt.c.id == r.id).values(**vals))
                await _set_batch(conn, b.id, progress=round(min(len(rows), i + CHUNK) / len(rows) * 100))
            await publish(payload.tenantId, "leases.import.progress", {"batchId": b.id})
    except Exception:
        async with tenant_tx(payload.tenantId) as conn:
            await _set_batch(conn, b.id, status="failed")
        raise
    n = {k: sum(1 for o in outcomes.values() if o == k) for k in ("created", "updated", "failed", "skipped")}
    async with tenant_tx(payload.tenantId) as conn:
        await _set_batch(conn, b.id, status="committed", progress=100, retry_only=False, committed_at=now())
        await notify(
            conn,
            b.tenant_id,
            b.created_by,
            f"Import {b.code} finished",
            f"{n['created'] + n['updated']} created · {n['failed']} failed",
            f"/leases/imports/{b.code}",
        )
    await publish(payload.tenantId, "leases.import.committed", {"batchId": b.id})
    return n
