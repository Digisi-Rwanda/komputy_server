"""Portfolio read model + report files (V = komputy_server apps/leases/views.py, C:532 reconciliations).

Everything comes from `lease_books.rows`, so the overview, journals and disclosures share one set of numbers.
Money stays Decimal and leaves as 2dp strings (the original returned floats; the API contract is decimal strings).
"""

import csv
import hashlib
import io
from collections import defaultdict
from datetime import date
from decimal import Decimal
from typing import Any

from sqlalchemy import select

from komputy_workers.contracts import LeasesReportPayload
from komputy_workers.leases import disclosures
from komputy_workers.leases.close import books_of, posted_of
from komputy_workers.leases.common import invalid, new_id, segment_inputs, today
from komputy_workers.leases.domain.dates import add_days, month_end
from komputy_workers.leases.domain.engine import group_schedule, payments_due
from komputy_workers.runtime.db import table, tenant_tx
from komputy_workers.runtime.events import publish
from komputy_workers.runtime.registry import JobContext, job
from komputy_workers.runtime.storage import put_bytes

D0 = Decimal("0")
UI_STATUS = {"draft": "draft", "returned": "draft", "in_review": "submitted", "approved": "approved"}
XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
PARAGRAPHS = ["53(a)", "53(b)", "53(c)", "53(e)", "53(g)", "54", "55", "56", "57", "58"]


def m2(v: Decimal) -> str:
    return f"{v:.2f}"


def _d(v: Any) -> Decimal:
    try:
        return Decimal(str(v)) if v not in (None, "") else D0
    except Exception:
        return D0


def _add_months(key: str, n: int) -> str:
    y, m = int(key[:4]), int(key[5:7]) + n
    y, m = y + (m - 1) // 12, (m - 1) % 12 + 1
    return f"{y:04d}-{m:02d}"


def latest_closing(rates: dict[str, Any], key: str) -> Decimal | None:
    """The closing rate of the latest month up to `key`; None when there is no rate yet."""
    months = [m for m in rates if m <= key and rates[m][0]]
    return rates[max(months)][0] if months else None


async def portfolio(conn: Any, tenant_id: str, period: str | None) -> dict[str, Any]:
    """V:62-189 (plus per-lease `current` for the current / non current report)."""
    lt, vt, ct = table("leases"), table("lease_versions"), table("lease_counterparties")
    leases = list((await conn.execute(select(lt).where(lt.c.tenant_id == tenant_id))).all())
    versions: dict[str, list[Any]] = defaultdict(list)
    for v in (await conn.execute(select(vt).where(vt.c.tenant_id == tenant_id).order_by(vt.c.n))).all():
        versions[v.lease_id].append(v)
    books = {b.lease_id: b for b in await books_of(conn, tenant_id)}
    cps = dict((await conn.execute(select(ct.c.id, ct.c.name).where(ct.c.tenant_id == tenant_id))).all())
    et = table("lease_entities")
    entity = (await conn.execute(select(et).where(et.c.tenant_id == tenant_id))).first()

    key = period or date.today().strftime("%Y-%m")
    from komputy_workers.leases import fx
    from komputy_workers.leases.common import in_force, setup_versions

    functional = entity.currency if entity else ""
    smes = bool(entity) and entity.framework == "SMES"
    fxv = in_force(await setup_versions(conn, tenant_id, "fx"), month_end(key))
    rates = fx.rates_of(fxv.data if fxv else None)
    untranslated: set[str] = set()
    fy_start = int(entity.fy_start_month or 1) if entity else 1
    fy_first = f"{int(key[:4]) - (1 if int(key[5:7]) < fy_start else 0):04d}-{fy_start:02d}"
    next12 = _add_months(key, 12)
    tot: dict[str, Decimal] = defaultdict(lambda: D0)
    by_class: dict[str, Decimal] = defaultdict(lambda: D0)
    rou_class: dict[str, list[Decimal]] = defaultdict(lambda: [D0, D0])  # [ROU carrying, depreciation YTD]
    maturity = {"< 1 yr": D0, "1 to 2 yrs": D0, "2 to 5 yrs": D0, "> 5 yrs": D0}
    roll: dict[str, Decimal] = defaultdict(lambda: D0)
    due30, due30n, due_first = D0, 0, ""
    due_from = today() if key == today()[:7] else add_days(month_end(key), 1)  # a past period: the 30 days after it
    register = []
    for lz in leases:
        vs = versions.get(lz.id, [])
        latest = vs[-1] if vs else None
        approved = [v for v in vs if v.status == "approved"]
        src = approved[-1] if approved else latest
        terms = src.terms if src else {}
        b = books.get(lz.id)
        src_rows = await disclosures.rows_at(conn, lz, b, approved, key, smes) if b and approved else []
        if b and functional and lz.currency != functional and src_rows:  # IAS 21: shown in the functional currency
            t_rows = fx.functional_rows(b.journals or [], src_rows, rates.get(lz.currency, {}), key, lz.currency)
            if t_rows is None:
                untranslated.add(lz.currency)
                src_rows = []
            else:
                src_rows = t_rows
        rows = {r["month"]: r for r in src_rows}
        cur = rows.get(key)
        liab = _d(cur["liabClosing"]) if cur else D0
        rou = _d(cur["rouClosing"]) if cur else D0
        current = D0
        if b and approved:
            tot["liability"] += liab
            tot["rou"] += rou
            current = disclosures.current_portion([rows[m] for m in sorted(rows)], key)
            tot["current"] += current
            by_class[lz.asset_class] += liab
            rou_class[lz.asset_class][0] += rou
            for m, r in rows.items():
                if fy_first <= m <= key:
                    for c in ("additions", "interest", "payments", "remeasurement", "derecognised", "depreciation", "fxDiff"):
                        roll[c] += _d(r.get(c))
                    rou_class[lz.asset_class][1] += _d(r.get("depreciation"))
                    if m == fy_first:
                        roll["opening"] += _d(r.get("liabOpening"))
                if m > key:
                    y = (int(m[:4]) - int(key[:4])) * 12 + int(m[5:7]) - int(key[5:7])
                    bucket = (
                        "< 1 yr" if y <= 12 else "1 to 2 yrs" if y <= 24 else "2 to 5 yrs" if y <= 60 else "> 5 yrs"
                    )
                    maturity[bucket] += _d(r.get("payments"))
            # from the contract, not the schedule: an expensed lease has no schedule, and its rent is due all the same
            due = payments_due(segment_inputs(approved), due_from)
            rate_now = latest_closing(rates.get(lz.currency, {}), key) if functional and lz.currency != functional else Decimal(1)
            if due and rate_now is None:
                untranslated.add(lz.currency)
            elif due:
                due30 += sum((f.amount for f in due), D0) * rate_now
                due30n += 1
                due_first = min(due_first or due[0].date, *(f.date for f in due))
        end = (terms or {}).get("endDate") or (lz.contract_end_date.isoformat() if lz.contract_end_date else None)
        status = UI_STATUS.get(latest.status, latest.status) if latest else "draft"
        if latest and latest.status == "approved" and latest.event not in (None, "", "initial", "new"):
            status = "modified"
        if latest and latest.event == "termination" and latest.status == "approved":
            status = "terminated"
        if status == "approved" and end and end[:7] <= _add_months(key, 6):
            status = "expiring"
        rate = src.rate if src else None
        register.append(
            {
                "id": lz.id,
                "code": lz.code,
                "name": lz.name,
                "counterparty": cps.get(lz.counterparty_id, ""),
                "assetClass": lz.asset_class,
                "entity": entity.name if entity else "",
                "start": (terms or {}).get("commencementDate"),
                "end": end,
                "liability": m2(liab) if b else None,
                "rouAsset": m2(rou) if b else None,
                "current": m2(current) if b else None,
                "nonCurrent": m2(liab - current) if b else None,
                "rate": str(_d((rate or {}).get("value"))) if rate else None,
                "status": status,
                "exempt": "short-term" if b and b.exempt else None,
                "createdBy": latest.created_by if latest else "",
                "currency": lz.currency,
                "verificationFailed": lz.verification_failed,
                "updatedAt": lz.updated_at.isoformat(),
            }
        )
    active = [r for r in register if r["status"] in ("approved", "modified", "expiring")]
    expiring = sorted([r for r in active if r["end"] and r["end"][:7] <= next12], key=lambda r: r["end"])
    closing = (
        roll["opening"]
        + roll["additions"]
        + roll["interest"]
        - roll["payments"]
        + roll["remeasurement"]
        - roll["derecognised"]
        + roll["fxDiff"]
    )
    return {
        "period": key,
        "currency": entity.currency if entity else "USD",
        "register": register,
        "overview": {
            "liability": m2(tot["liability"]),
            "rou": m2(tot["rou"]),
            "current": m2(tot["current"]),
            "nonCurrent": m2(tot["liability"] - tot["current"]),
            "due30": m2(due30),
            "due30Count": due30n,
            "due30First": due_first or None,
            "expiring12": len(expiring),
            "active": len(active),
            "entities": 1 if entity else 0,
            "byClass": [[k, m2(v)] for k, v in sorted(by_class.items(), key=lambda x: -x[1])],
            "rollForward": [
                {"label": "Opening", "value": m2(roll["opening"]), "kind": "total"},
                {"label": "Additions", "value": m2(roll["additions"])},
                {"label": "Interest", "value": m2(roll["interest"])},
                {"label": "Payments", "value": m2(-roll["payments"])},
                {"label": "Modifications", "value": m2(roll["remeasurement"] - roll["derecognised"])},
                *([{"label": "Exchange differences", "value": m2(roll["fxDiff"])}] if roll["fxDiff"] else []),
                {"label": "Closing", "value": m2(closing), "kind": "total"},
            ],
            "expiries": [
                [r["id"], r["code"], r["name"], r["counterparty"], r["end"], r["liability"] or "0.00"] for r in expiring[:10]
            ],
            "maturity": [[k, m2(v)] for k, v in maturity.items()],
            "rouByClass": [[k, m2(v[0]), m2(v[1])] for k, v in sorted(rou_class.items(), key=lambda x: -x[1][0])],
            "depreciationYtd": m2(roll["depreciation"]),
            "interestYtd": m2(roll["interest"]),
            "paymentsYtd": m2(roll["payments"]),
            "fyFrom": fy_first,
            "untranslated": sorted(untranslated),  # lease currencies left out until their exchange rates are in Settings
        },
    }


async def lease_schedule(conn: Any, tenant_id: str, lease_id: str) -> dict[str, Any]:
    """V:192-232 figures: monthly rows, annual by FY, journals."""
    bt, et = table("lease_books"), table("lease_entities")
    b = (await conn.execute(select(bt).where(bt.c.tenant_id == tenant_id, bt.c.lease_id == lease_id))).first()
    entity = (await conn.execute(select(et).where(et.c.tenant_id == tenant_id))).first()
    rows = b.rows if b else []
    return {
        "exempt": bool(b.exempt) if b else None,
        "engineVersion": b.engine_version if b else None,
        "computedAt": b.computed_at.isoformat() if b else None,
        "monthly": rows,
        "annual": group_schedule([dict(r) for r in rows], "year", int(entity.fy_start_month) if entity else 1)
        if rows
        else [],
        "journals": b.journals if b else [],
    }


async def reconciliations(conn: Any, tenant_id: str, period: str) -> list[dict[str, Any]]:
    """C:532-582 for the close run of `period`."""
    end = month_end(period)
    crt, jbt, jlt = table("lease_close_runs"), table("lease_journal_batches"), table("lease_journal_lines")
    c = (await conn.execute(select(crt).where(crt.c.tenant_id == tenant_id, crt.c.period == period))).first()
    liab_books = rou_books = D0
    for b in await books_of(conn, tenant_id):
        row = None
        for r in b.rows:
            if r["periodEnd"] <= end:
                row = r
        if row:
            liab_books += Decimal(row["liabClosing"])
            rou_books += Decimal(row["rouClosing"])
    posted = await posted_of(conn, tenant_id)
    batch = (
        (await conn.execute(select(jbt).where(jbt.c.tenant_id == tenant_id, jbt.c.id == c.batch_id))).first()
        if c and c.batch_id
        else None
    )
    lines = list((await conn.execute(select(jlt).where(jlt.c.batch_id == batch.id))).all()) if batch else []

    def gl(accs: tuple[str, ...]) -> Decimal:
        v = sum((a for per in posted.values() for k, a in per.items() if k in accs), D0)
        return v + sum((ln.debit - ln.credit for ln in lines if ln.account in accs), D0)

    liab_gl, rou_gl = -gl(("lease_liability",)), gl(("rou_cost", "rou_accdep"))
    dr, cr = sum((ln.debit for ln in lines), D0), sum((ln.credit for ln in lines), D0)
    return [
        {
            "id": "liab",
            "label": "Lease liability: subledger vs GL",
            "books": m2(liab_books),
            "gl": m2(liab_gl),
            "ok": abs(liab_books - liab_gl) < Decimal("0.01"),
            "diff": m2(liab_books - liab_gl),
        },
        {
            "id": "rou",
            "label": "ROU asset (net): subledger vs GL",
            "books": m2(rou_books),
            "gl": m2(rou_gl),
            "ok": abs(rou_books - rou_gl) < Decimal("0.01"),
            "diff": m2(rou_books - rou_gl),
        },
        {
            "id": "bal",
            "label": "Batch debits = credits",
            "books": m2(dr),
            "gl": m2(cr),
            "ok": batch is not None and dr == cr,
            "diff": m2(dr - cr),
        },
    ]


def report_csv(kind: str, pf: dict[str, Any]) -> list[list[Any]]:
    """Rows of the downloadable report; `disclosure` is the IFRS 16 pack (sections separated by a blank row)."""
    ov, cur = pf["overview"], pf["currency"]
    roll = [["Roll forward", "Amount", "Currency"], *[[r["label"], r["value"], cur] for r in ov["rollForward"]]]
    mat = [["Maturity (undiscounted)", "Amount", "Currency"], *[[k, v, cur] for k, v in ov["maturity"]]]
    split = [
        ["Lease", "Name", "Liability", "Current", "Non current", "Currency"],
        *[
            [r["code"], r["name"], r["liability"], r["current"], r["nonCurrent"], r["currency"]]
            for r in pf["register"]
            if r["liability"] is not None
        ],
        ["Total", "", ov["liability"], ov["current"], ov["nonCurrent"], cur],
    ]
    if kind == "roll_forward":
        return roll
    if kind == "maturity":
        return mat
    if kind == "current_split":
        return split
    rou = [["ROU asset by class", "Carrying amount", "Depreciation YTD"], *ov["rouByClass"]]
    other = [
        ["Item", "Amount", "Currency"],
        ["Interest expense YTD", ov["interestYtd"], cur],
        ["Depreciation YTD", ov["depreciationYtd"], cur],
        ["Total cash outflow YTD", ov["paymentsYtd"], cur],
        ["Financial year from", ov["fyFrom"], ""],
        ["IFRS 16 paragraphs", " ".join(PARAGRAPHS), ""],
    ]
    out: list[list[Any]] = [["IFRS 16 disclosure pack", pf["period"], cur]]
    for sec in (roll, mat, split, rou, other):
        out += [[], *sec]
    return out


@job("leases.report")
async def report(payload: LeasesReportPayload, ctx: JobContext) -> dict:
    tid, kind = payload.tenantId, payload.reportKind
    async with tenant_tx(tid) as conn:
        if kind == "lease_schedule":
            if not payload.leaseId:
                raise invalid("Choose a lease.")
            return {"fileId": None, "data": await lease_schedule(conn, tid, payload.leaseId)}
        if kind == "reconciliation":
            if not payload.period:
                raise invalid("Choose a period.")
            return {"fileId": None, "data": {"reconciliations": await reconciliations(conn, tid, payload.period)}}
        if kind in ("notes", "disclosure"):
            pack = await disclosures.notes(conn, tid, payload.period)
            if kind == "notes":
                return {"fileId": None, "data": pack}
        else:
            pf = await portfolio(conn, tid, payload.period)
            if kind == "portfolio":
                return {"fileId": None, "data": pf}
    if kind == "disclosure":  # the IFRS 16 notes as a workbook
        raw, period, ext, ctype = disclosures.workbook(pack), pack["period"], "xlsx", XLSX
    else:
        buf = io.StringIO()
        csv.writer(buf).writerows(report_csv(kind, pf))
        raw, period, ext, ctype = buf.getvalue().encode(), pf["period"], "csv", "text/csv"
    file_id, name = payload.fileId or new_id(), f"leases-{kind.replace('_', '-')}-{period}.{ext}"
    key = f"t/{tid}/leases-report/{file_id}/{name}"
    await put_bytes(key, raw, ctype)
    async with tenant_tx(tid) as conn:
        await conn.execute(
            table("files")
            .insert()
            .values(
                id=file_id,
                tenant_id=tid,
                purpose="leases-report",
                key=key,
                filename=name,
                content_type=ctype,
                size=len(raw),
                sha256=hashlib.sha256(raw).hexdigest(),
                status="uploaded",
                created_by=payload.requestedBy,
            )
        )
    await publish(tid, "leases.report.ready", {"fileId": file_id, "kind": kind, "period": period})
    return {"fileId": file_id, "data": None}
