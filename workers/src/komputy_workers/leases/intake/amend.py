"""Amendments: find the lease a document changes, and say whether a change can be recorded on it now.

A contract reference (the lease code, or the reference the lease came in with) is a match on its own. Otherwise the
landlord must match and the address or lease name must share a word; the best such lease wins only if no other ties it.
"""

import re
from typing import Any

from sqlalchemy import select

from komputy_workers.leases.common import chain_of, is_exempt, pending_of
from komputy_workers.leases.intake import val
from komputy_workers.runtime.db import table

REF, DETAILS = "ref", "details"


def _norm(s: str) -> str:
    return re.sub(r"[^a-z0-9]+", "", (s or "").lower())


def _words(s: str) -> set[str]:
    return {w for w in re.findall(r"[a-z0-9]+", (s or "").lower()) if len(w) > 2}


def best_match(fields: dict, leases: list[dict]) -> tuple[str | None, str | None]:
    """(lease id, how: ref or details) from candidate dicts {id, refs, lessor, words}; (None, None) when unsure."""
    ref = _norm(val(fields, "amends_ref")) or _norm(val(fields, "lease_ref"))
    if ref:
        hits = [x["id"] for x in leases if ref in x["refs"]]
        if len(hits) == 1:
            return hits[0], REF
    lessor = _norm(val(fields, "lessor"))
    words = _words(f"{val(fields, 'location')} {val(fields, 'name')}")
    scored = []
    for x in leases:
        same = lessor and x["lessor"] and (lessor in x["lessor"] or x["lessor"] in lessor)
        overlap = len(words & x["words"])
        if same and overlap:
            scored.append((min(overlap, 5), x["id"]))
    scored.sort(reverse=True)
    if scored and (len(scored) == 1 or scored[0][0] > scored[1][0]):
        return scored[0][1], DETAILS
    return None, None


async def candidates(conn: Any, tenant_id: str) -> list[dict]:
    lt, ct, vt = table("leases"), table("lease_counterparties"), table("lease_versions")
    rows = (await conn.execute(
        select(lt.c.id, lt.c.code, lt.c.name, lt.c.location, ct.c.name.label("lessor"))
        .select_from(lt.outerjoin(ct, ct.c.id == lt.c.counterparty_id))
        .where(lt.c.tenant_id == tenant_id)
    )).all()
    attrs = {r.lease_id: r.attributes or {} for r in (await conn.execute(
        select(vt.c.lease_id, vt.c.attributes).where(vt.c.tenant_id == tenant_id, vt.c.n == 1))).all()}
    return [
        {
            "id": r.id,
            "refs": {x for x in (_norm(r.code), _norm(str((attrs.get(r.id) or {}).get("lease_ref") or ""))) if x},
            "lessor": _norm(r.lessor or ""),
            "words": _words(f"{r.location or ''} {r.name or ''}"),
        }
        for r in rows
    ]


async def target_issues(conn: Any, tenant_id: str, lease_id: str, how: str | None = None) -> list[dict]:
    """Why a change can't be recorded on the lease now (errors), or how sure the match is (a warning)."""
    lt, vt = table("leases"), table("lease_versions")
    lease = (await conn.execute(select(lt.c.code, lt.c.name).where(lt.c.tenant_id == tenant_id, lt.c.id == lease_id))).first()
    if lease is None:
        return [{"field": "lease", "level": "error", "message": "That lease no longer exists. Choose the lease this document changes."}]
    vs = list((await conn.execute(select(vt).where(vt.c.lease_id == lease_id).order_by(vt.c.n))).all())
    ch = chain_of(vs)
    out: list[dict[str, Any]] = []
    if not ch:
        out.append({"field": "lease", "level": "error", "message": f"{lease.code} isn't approved yet. Approve it first, then confirm this change."})
    elif ch[-1].event == "termination":
        out.append({"field": "lease", "level": "error", "message": f"{lease.code} has already ended."})
    elif is_exempt(ch[0]):
        out.append({"field": "lease", "level": "error", "message": f"{lease.code} is a short-term or low-value lease, so there is nothing to remeasure."})
    elif pending_of(vs):
        out.append({"field": "lease", "level": "error", "message": f"{lease.code} already has a change waiting for approval. Approve or withdraw it first."})
    if how == DETAILS:
        out.append({"field": "lease", "level": "warning", "message": f"Matched to {lease.code} · {lease.name} by landlord and address. Check it's the right lease."})
    return out


async def resolve(conn: Any, tenant_id: str, fields: dict, lease_id: str | None) -> tuple[str | None, list[dict]]:
    """(target lease id, issues): the lease the user chose, else the best match."""
    how = None
    if not lease_id:
        lease_id, how = best_match(fields, await candidates(conn, tenant_id))
    if not lease_id:
        return None, [{"field": "lease", "level": "error", "message": "We couldn't tell which lease this changes. Choose it below."}]
    return lease_id, await target_issues(conn, tenant_id, lease_id, how)


def with_issues(status: str, more: list[dict]) -> str:
    if any(i["level"] == "error" for i in more):
        return "error"
    if more and status == "ready":
        return "needs_review"
    return status
