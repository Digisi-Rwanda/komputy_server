"""Approved intake items -> draft leases: _commit_row plus step rents, options, components, attributes, document, source."""

from datetime import date, timedelta
from types import SimpleNamespace
from typing import Any

from sqlalchemy import select

from komputy_workers.leases.common import new_id
from komputy_workers.leases.imports import _commit_row
from komputy_workers.leases.intake import KEYS, val
from komputy_workers.leases.intake.checks import to_money
from komputy_workers.runtime.db import table


def _next_day(d: str) -> str:
    return (date.fromisoformat(d) + timedelta(days=1)).isoformat()


def payment_rule(fields: dict, pays: list[dict]) -> tuple[dict | None, list[dict]]:
    """(terms.paymentRule, terms.manualLines). The engine takes one recurring rule with amountSteps (base resets from a
    date), so step rents, rent free gaps and CPI-reset lines become steps; one-off dated lines become manual lines.
    Variable lines are not part of the liability (IFRS 16.27) and are only stored."""
    cd, ed = val(fields, "commencement_date"), val(fields, "end_date")
    rec = sorted(
        ((val(p, "from"), val(p, "to") or ed, val(p, "amount"), val(p, "frequency")) for p in pays
         if val(p, "kind") != "variable" and val(p, "from") and (val(p, "to") or ed) > val(p, "from")),
    )
    manual = [
        {"date": val(p, "from"), "amount": val(p, "amount"), "kind": "fixed"}
        for p in pays
        if val(p, "kind") != "variable" and val(p, "from") and val(p, "to") and val(p, "to") <= val(p, "from")
    ]
    if not rec:
        return None, manual
    # shortcut: one frequency per lease (the first line's), lines with another frequency use it too; split per frequency when the engine takes several rules
    freq = rec[0][3] or val(fields, "frequency") or "monthly"
    steps: list[dict] = []
    if rec[0][0] > cd:
        steps.append({"from": cd, "amount": "0"})
    for i, (f, t, a, _fq) in enumerate(rec):
        if i or steps:
            steps.append({"from": f, "amount": a})
        nxt = rec[i + 1][0] if i + 1 < len(rec) else None
        if t < ed and (nxt is None or nxt > _next_day(t)):
            steps.append({"from": _next_day(t), "amount": "0"})  # gap = rent free
    rule = {
        "amount": rec[0][2],
        "frequency": freq,
        "timing": val(fields, "timing") or "advance",
        "rentFreeMonths": int(val(fields, "rent_free_months") or 0),
        "escalation": escalation(fields),
        **({"amountSteps": steps} if steps else {}),
    }
    return rule, manual


def escalation(fields: dict) -> dict:
    """terms.paymentRule.escalation: a fixed % increase every N months (default yearly), else none. pct is a ratio."""
    pct = to_money(val(fields, "escalation_pct"))
    if not pct or pct <= 0:
        return {"type": "none"}
    every = val(fields, "escalation_every_months")
    return {"type": "fixed_pct", "pct": str(pct / 100), "everyMonths": int(every) if every.isdigit() and int(every) > 0 else 12}


def shaper(fields: dict, arrays: dict):
    def shape(terms: dict, assessment: dict) -> None:
        rule, manual = payment_rule(fields, arrays.get("payments") or [])
        if rule:
            terms["paymentRule"] = rule
        else:
            terms.pop("paymentRule", None)
        terms["manualLines"] = manual
        non_lease = sum((to_money(val(c, "amount")) or 0 for c in arrays.get("components") or [] if val(c, "kind") == "non_lease"), 0)
        terms["nonLeasePerPayment"] = str(non_lease)
        opts = [o for o in arrays.get("options") or [] if val(o, "kind") in ("extension", "termination")]
        assessment["options"] = [
            {
                "kind": val(o, "kind"),
                "exerciseFrom": val(o, "exercise_from") or None,
                "exerciseTo": val(o, "exercise_to") or None,
                "newEndDate": val(o, "new_end_date") or None,
                "price": val(o, "price") or None,
                "reasonablyCertain": val(o, "reasonably_certain") == "true",
                "rationale": "Per contract (intake): confirm in review",
            }
            for o in opts
        ]
        po = next((o for o in arrays.get("options") or [] if val(o, "kind") == "purchase"), None)
        if po or val(fields, "purchase_option_price"):
            certain = val(po, "reasonably_certain") if po else val(fields, "purchase_option_certain")
            assessment["purchaseOption"] = {"exists": True, "reasonablyCertain": certain == "true", "rationale": "Per contract (intake): confirm in review"}
        assessment["termRationale"] = "Non cancellable term per contract (intake)."

    return shape


async def commit_item(conn: Any, b: Any, r: Any, file: Any | None) -> tuple[str, str]:
    """One savepoint's worth: draft lease + child rows. Returns (lease id, code)."""
    fields, arrays = r.fields or {}, r.arrays or {}
    pays = arrays.get("payments") or []
    values = {k: val(fields, k) for k in KEYS}
    first = next((p for p in pays if val(p, "kind") != "variable"), pays[0] if pays else {})
    values |= {"payment_amount": val(first, "amount"), "frequency": values["frequency"] or val(first, "frequency")}
    if values["exemption"] == "":
        values["exemption"] = "none"
    row = SimpleNamespace(values=values, action="create", lease_id=None, name=values["name"])
    batch = SimpleNamespace(mapping={k: k for k in values}, tenant_id=b.tenant_id, created_by=b.created_by, id=b.id, file_name=r.file_name or b.code)
    lid, code = await _commit_row(conn, batch, row, shaper(fields, arrays))
    t = b.tenant_id
    vt, lt = table("lease_versions"), table("leases")
    vid = (await conn.execute(select(vt.c.id).where(vt.c.lease_id == lid, vt.c.n == 1))).scalar_one()
    known = set(KEYS) - {"lease_ref", "name", "asset_class", "lessor", "location", "currency", "cost_centre"}
    attrs = {**(r.values or {}), **{k: val(fields, k) for k in ("entity", "deposit", "notes", "lease_ref") if val(fields, k)}}
    await conn.execute(vt.update().where(vt.c.id == vid).values(attributes=attrs))
    for i, p in enumerate(pays):
        await conn.execute(table("lease_payment_lines").insert().values(
            id=new_id(), tenant_id=t, version_id=vid, seq=i, from_date=_d(val(p, "from")), to_date=_d(val(p, "to")),
            amount=to_money(val(p, "amount")) or 0, frequency=val(p, "frequency") or values["frequency"] or "monthly",
            kind=val(p, "kind") or "fixed", index_name=val(p, "index_name") or None, index_base=val(p, "index_base") or None))
    for o in arrays.get("options") or []:
        await conn.execute(table("lease_options").insert().values(
            id=new_id(), tenant_id=t, version_id=vid, kind=val(o, "kind") or "extension", exercise_from=_d(val(o, "exercise_from")),
            exercise_to=_d(val(o, "exercise_to")), new_end_date=_d(val(o, "new_end_date")), price=to_money(val(o, "price")),
            reasonably_certain=val(o, "reasonably_certain") == "true"))
    for c in arrays.get("components") or []:
        await conn.execute(table("lease_components").insert().values(
            id=new_id(), tenant_id=t, version_id=vid, name=val(c, "name") or "Component", kind=val(c, "kind") or "non_lease",
            amount=to_money(val(c, "amount")) or 0, frequency=val(c, "frequency") or "monthly"))
    src = {k: {x: f[x] for x in ("source", "page", "quote") if f.get(x) is not None} for k, f in fields.items() if k in known or k in KEYS}
    await conn.execute(lt.update().where(lt.c.id == lid).values(intake_source={"batch": b.code, "item": str(r.id), "fields": src}))
    if file is not None:
        dt = table("lease_documents")
        dup = (await conn.execute(select(dt.c.id).where(dt.c.tenant_id == t, dt.c.sha256 == file.sha256))).first()
        if dup is None:  # shortcut: a multi-lease file attaches to its first lease only (sha256 is unique per tenant)
            await conn.execute(dt.insert().values(
                id=new_id(), tenant_id=t, lease_id=lid, version_n=1, name=file.filename, size=file.size, content_type=file.content_type,
                sha256=file.sha256, kind="contract", storage_key=file.key, uploaded_by=b.created_by))
    return lid, code


def _d(s: str) -> date | None:
    return date.fromisoformat(s) if s else None
