import copy
from datetime import date
from typing import Any

from komputy_workers.contracts import LeasesEventPreviewPayload
from komputy_workers.leases import rules, sme
from komputy_workers.leases.common import (
    D,
    chain_of,
    curve_rate,
    day_count,
    exemption_of,
    in_force,
    load,
    segment_inputs,
    setup_versions,
    short_term_errors,
    term_years,
    validate_version,
    version_ns,
)
from komputy_workers.leases.domain import sublease
from komputy_workers.leases.domain.dates import is_iso_date, month_key
from komputy_workers.leases.domain.engine import compute, exempt_impact, s2
from komputy_workers.runtime.db import tenant_tx
from komputy_workers.runtime.registry import JobContext, job


def event_version(vs: list[Any], ev: dict[str, Any], major_part_pct: Any = 75, exemption: str = "none") -> tuple[Any, dict[str, str]]:
    """S:734-772. Returns (unsaved version, field errors). A sublease (B58) is added to the terms with its classification;
    `exemption` is the head lease's (none | short_term | low_value)."""
    last = chain_of(vs)[-1]
    terms = copy.deepcopy(last.terms)
    eff = ev.get("effectiveDate") or ""
    if not is_iso_date(eff):
        return None, {"effectiveDate": "Choose the effective date."}
    subs = terms.get("subleases") or []
    if ev.get("event") == "sublease":
        s = ev.get("sublease") or {}
        if exemption == "low_value":
            return None, {"event": ("A lease of a low-value asset that you sublet, or expect to sublet, doesn't qualify for the "
                                    "low-value exemption (IFRS 16 B7).")}
        if exemption != "none" and terms.get("saleLeaseback"):
            return None, {"event": "Subleases of an expensed leaseback aren't built yet. Record this one outside Komputy for now."}
        short_term = exemption == "short_term"
        errs = sublease.errors(s, eff, terms, subs)
        if short_term and s.get("classification") == "finance":
            errs["classification"] = "Your own lease is short-term and expensed, so a sublease of it is an operating lease (IFRS 16 B58(a))."
        if errs:
            return None, errs
        rate = (last.rate or {}).get("value") or "0"  # 68: the head lease's discount rate
        rec = sublease.record(s, eff, terms, str(rate), D(major_part_pct), short_term)
        frac = None if short_term else sublease.rou_fraction(rec, subs)
        terms["subleases"] = [*subs, rec]
        return version_ns(
            n=len(vs) + 1, event="sublease", effective_date=date.fromisoformat(eff),
            reason=(ev.get("reason") or "").strip() or f"Sublease to {rec['sublessee']}",
            terms=terms, assessment=copy.deepcopy(last.assessment), rate=last.rate, scope_decrease=frac,
        ), {}
    if ev.get("event") == "sublease_end":
        x = ev.get("subleaseEnd") or {}
        errs = sublease.end_errors(subs, x.get("index"), x.get("fee"), eff)
        if errs:
            return None, errs
        i = x["index"]
        terms["subleases"] = [{**s, "ended": eff, "endFee": str(D(x.get("fee") or "0"))} if j == i else s for j, s in enumerate(subs)]
        return version_ns(
            n=len(vs) + 1, event="sublease_end", effective_date=date.fromisoformat(eff),
            reason=(ev.get("reason") or "").strip() or f"Sublease to {subs[i]['sublessee']} ended early",
            terms=terms, assessment=copy.deepcopy(last.assessment), rate=last.rate, scope_decrease=None,
        ), {}
    running = [x for x in subs if sublease.last_day(x) >= eff]
    if running and ev.get("event") == "termination":
        return None, {"effectiveDate": (f"The lease is sublet to {running[0]['sublessee']} until {sublease.last_day(running[0])}. Record that the sublease ended first: "
                                         "press End early next to it on the lease's Summary. Both can happen on the same day.")}
    if running and ev.get("newEndDate") and is_iso_date(ev["newEndDate"]) and any(sublease.last_day(x) > ev["newEndDate"] for x in running):
        return None, {"endDate": "The lease would end before a sublease of it does. End the sublease first (End early, on the lease's Summary), or keep the later end date."}
    if ev.get("newAmount") and terms.get("paymentRule"):
        steps = [s for s in terms["paymentRule"].get("amountSteps") or [] if s["from"] < eff]
        terms["paymentRule"]["amountSteps"] = [*steps, {"from": eff, "amount": str(D(ev["newAmount"]))}]
    if ev.get("newEndDate"):
        if not is_iso_date(ev["newEndDate"]):
            return None, {"endDate": "Enter a valid end date."}
        terms["endDate"] = ev["newEndDate"]
    if ev.get("event") not in ("index", "term", "modification", "termination"):
        return None, {"event": "Unknown event type."}
    rate = ev.get("rate") or {}
    if ev["event"] in ("index", "termination") or exemption != "none":
        rate = last.rate  # index changes keep the original rate (IFRS 16.42(b)); termination and an expensed lease need none
    return version_ns(
        n=len(vs) + 1,
        event=ev["event"],
        effective_date=date.fromisoformat(eff),
        reason=(ev.get("reason") or "").strip(),
        terms=terms,
        assessment=copy.deepcopy(last.assessment),
        rate=rate,
        scope_decrease=D(ev["scopeDecrease"]) if ev.get("scopeDecrease") and exemption == "none" else None,  # no asset to reduce
        termination_penalty=D(ev.get("terminationPenalty")) if ev["event"] == "termination" else None,
    ), {}


async def revised_rate(conn: Any, lease: Any, v: Any) -> dict[str, Any]:
    """No rate given for a modification or term change: the curve rate in force on the effective date for the remaining
    term (IFRS 16.39-40 and 45 remeasure with a revised rate at that date)."""
    eff = v.effective_date.isoformat()
    curve = in_force(await setup_versions(conn, lease.tenant_id, "curves"), eff)
    yrs = term_years(eff, v.terms["endDate"])
    return {"value": curve_rate(curve, lease.currency, yrs) or "", "source": "curve", "curveVersion": curve.version if curve else None, "termYears": yrs}


async def capitalise(conn: Any, lease: Any, vs: list[Any], ev: dict[str, Any], major: Any, exemption: str) -> tuple[Any, dict[str, str]] | None:
    """A change after which an expensed lease no longer qualifies: the version that puts it on the balance sheet from that
    day, or None when the lease stays expensed. A short-term lease is a new lease when it is modified or its term changes
    (IFRS 16.7), so it has to be short-term again from then; a low-value lease stops qualifying when it is sublet (B7).
    The rate is the one given, or the company's for the time left."""
    last = chain_of(vs)[-1]
    eff, kind = ev.get("effectiveDate") or "", ev.get("event")
    if exemption == "none" or (last.terms or {}).get("saleLeaseback") or not is_iso_date(eff) or eff <= last.terms["commencementDate"]:
        return None
    end = ev.get("newEndDate") or last.terms["endDate"]
    if exemption == "short_term" and kind in ("term", "modification"):
        if not is_iso_date(end) or end < eff:
            return None
        why = (await short_term_errors(conn, eff, end, last.assessment or {})).get("exemption")
    else:
        why = "It is sublet, so it doesn't qualify for the low-value exemption (IFRS 16 B7)." if exemption == "low_value" and kind == "sublease" else None
    if not why:
        return None
    given = ev.get("rate") or {}
    fields = {"event": kind, "effective_date": date.fromisoformat(eff), "terms": {**last.terms, "endDate": end}, "n": last.n}
    rate = given if given.get("value") else await revised_rate(conn, lease, version_ns(**fields))
    assessment = {**copy.deepcopy(last.assessment or {}), "exemption": "none", "exemptionRationale": "", "exemptionEnded": {"was": exemption, "on": eff, "why": why}}
    now = version_ns(n=last.n, event=last.event, effective_date=last.effective_date, terms=last.terms, assessment=assessment, rate=rate, status="approved")
    v, errs = event_version([x for x in vs if x is not last and x.status != "approved"] + [now], {**ev, "scopeDecrease": None, "rate": rate}, major, "none")
    if v is not None:
        v.n = len(vs) + 1
    return v, errs


def draft_of(v: Any) -> dict[str, Any]:
    """The version fields N3 inserts for start_event (web shapes)."""
    return {
        "n": v.n,
        "event": v.event,
        "effectiveDate": v.effective_date.isoformat(),
        "reason": v.reason,
        "terms": v.terms,
        "assessment": v.assessment,
        "rate": v.rate,
        "scopeDecrease": str(v.scope_decrease) if v.scope_decrease is not None else None,
        "terminationPenalty": str(v.termination_penalty) if v.termination_penalty is not None else None,
    }


@job("leases.event_preview")
async def event_preview(payload: LeasesEventPreviewPayload, ctx: JobContext) -> dict:
    """S:775-788 preview_event (modification, index, term, termination impact)."""
    empty = {"ok": False, "segment": None, "journals": [], "draft": None}
    async with tenant_tx(payload.tenantId) as conn:
        lease, vs = await load(conn, payload.tenantId, payload.leaseId)
        ch = chain_of(vs)
        exemption = exemption_of(ch[-1].assessment) if ch else "none"
        if not ch:
            return {**empty, "errors": {"event": "This lease isn't approved yet. Edit the draft instead."}}
        if ch[-1].event == "termination":
            return {**empty, "errors": {"event": "This lease has already ended."}}
        if exemption != "none" and (payload.event or {}).get("event") != "sublease" and await sme.framework_of(conn, payload.tenantId) == sme.SMES:
            return {**empty, "errors": {"event": "Changes to a lease entered as short-term or low-value aren't built for IFRS for SMEs yet. Record this one outside Komputy for now."}}
        if (payload.event or {}).get("event") == "sublease" and await sme.framework_of(conn, payload.tenantId) == sme.SMES:
            return {**empty, "errors": {"event": "Subleases aren't built for IFRS for SMEs yet. Record this one outside Komputy for now."}}
        major = (await rules.params(conn, "sublease_classification", payload.event.get("effectiveDate") or "2019-01-01")).get("majorPartPct", 75)
        moved = await capitalise(conn, lease, vs, payload.event, major, exemption)
        v, errs = moved or event_version(vs, payload.event, major, exemption)
        if moved:
            exemption = "none"
        if v is not None and exemption == "none" and v.event in ("term", "modification") and not (v.rate or {}).get("value"):
            v.rate = await revised_rate(conn, lease, v)
        errs = errs or await validate_version(conn, lease, v, vs)
        if errs:
            return {**empty, "errors": errs}
        if v.event == "sublease_end" and exemption != "none":
            return {"errors": {}, "ok": True, "segment": None, "journals": [], "draft": draft_of(v), "sublease": end_preview(sublease.exempt_books(v.terms)[0], v)}
        if exemption != "none" and v.event != "sublease":  # no liability to remeasure: the rest of the rent is spread again
            return {"errors": {}, "ok": True, "segment": None, "journals": [], "draft": draft_of(v),
                    "expense": exempt_impact(segment_inputs(ch), segment_inputs([*ch, v]))}
        if exemption != "none":  # an operating sublease of a short-term lease (B58(a)): nothing leaves the books
            rec = v.terms["subleases"][-1]
            return {"errors": {}, "ok": True, "segment": None, "journals": [], "draft": draft_of(v),
                    "sublease": {**rec, "netInvestment": "0.00", "gain": "0.00", "rouDerecognised": "0.00"}}
        smes = await sme.framework_of(conn, payload.tenantId) == sme.SMES
        inputs = segment_inputs([*ch, v])
        c = compute(sme.without_slb(inputs) if smes else inputs, await day_count(conn, payload.tenantId))
        tr = await sme.treatment_of(conn, lease.id) if smes else None
    month = month_key(v.effective_date.isoformat())
    seg = c.segments[-1].to_json()
    if smes and (v.event == "index" or (tr or "").startswith("operating")):
        # IFRS for SMEs: an operating lease has no liability to remeasure, and on a finance lease an index change is
        # contingent rent expensed as paid (20.11). The change is still recorded so the payments and expense follow it.
        keep = {"L0": seg["liabBefore"], "R0": seg["rouBefore"], "liabAdj": "0.00", "rouAdj": "0.00", "derecLiab": "0.00", "derecRou": "0.00", "gainLoss": "0.00"}
        return {"errors": {}, "ok": c.ok, "segment": {**seg, **keep}, "journals": [], "draft": draft_of(v)}
    return {
        "errors": {},
        "ok": c.ok,
        "segment": seg,
        "journals": [j for j in c.journals if j["month"] == month and j["kind"] in (*(("initial",) if moved else ()), "remeasurement", "derecognition", "sublease_initial", "sublease_end")],
        "draft": draft_of(v),
        **({"sublease": {**sublease_preview(c, v, month), **({"headLiability": s2(c.segments[0].L0), "headRou": s2(c.segments[0].R0)} if moved else {})}} if v.event == "sublease" else {}),
        **({"sublease": end_preview(c.rows, v)} if v.event == "sublease_end" else {}),
    }


def end_preview(rows: list[dict[str, Any]], v: Any) -> dict[str, Any]:
    """What ending a sublease early does, for the form: the asset that comes back, and the gain, or the income of that month."""
    eff = v.effective_date.isoformat()
    rec = next(s for s in v.terms["subleases"] if s.get("ended") == eff)
    row = next((r for r in rows if r["month"] == month_key(eff)), {})
    before = next((r for r in reversed(rows) if r["month"] < month_key(eff)), {})
    return {**rec, "netInvestment": row.get("subleaseReturned", "0.00"), "gain": row.get("subleaseEndFee", "0.00"), "rouDerecognised": "0.00",
            "accruedBefore": before.get("subleaseAccrued", "0.00")}


def sublease_preview(c: Any, v: Any, month: str) -> dict[str, Any]:
    """What the form shows before the sublease is saved: Komputy's classification and why, and the amounts it books."""
    rec = v.terms["subleases"][-1]
    row = next((r for r in c.rows if r["month"] == month), {})
    return {**rec, "netInvestment": row.get("subleaseAdditions", "0.00"), "gain": row.get("subleaseGain", "0.00"),
            "rouDerecognised": row.get("rouDerecognised", "0.00") if rec["classification"] == "finance" else "0.00"}
