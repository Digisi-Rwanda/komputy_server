import copy
from datetime import date
from typing import Any

from komputy_workers.contracts import LeasesEventPreviewPayload
from komputy_workers.leases import fx, rules, sme
from komputy_workers.leases.common import (
    D,
    chain_of,
    day_count,
    entity_of,
    exemption_of,
    in_force,
    load,
    revised_rate,
    segment_inputs,
    setup_versions,
    short_term_errors,
    validate_version,
    version_ns,
)
from komputy_workers.leases.domain import impairment, slb, sublease
from komputy_workers.leases.domain.dates import is_iso_date, month_key
from komputy_workers.leases.domain.engine import compute, exempt_impact, s2
from komputy_workers.runtime.db import tenant_tx
from komputy_workers.runtime.registry import JobContext, job


def event_version(vs: list[Any], ev: dict[str, Any], major_part_pct: Any = 75, exemption: str = "none", smes_basis: str | None = None,
                  smes_class: tuple[str, str, Any] | None = None) -> tuple[Any, dict[str, str]]:
    """S:734-772. Returns (unsaved version, field errors). A sublease (B58) is added to the terms with its classification;
    `exemption` is the head lease's (none | short_term | low_value), or "operating" for an SME's operating lease, which has
    nothing on the balance sheet either. `smes_basis`: why a sublease can only be an operating lease under IFRS for SMEs;
    `smes_class`: otherwise the class Section 20 suggests, why, and the rate implicit in the sublease (None if operating)."""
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
        short_term = exemption == "short_term"
        errs = sublease.errors(s, eff, terms, subs)
        if short_term and s.get("classification") == "finance":
            errs["classification"] = "Your own lease is short-term and expensed, so a sublease of it is an operating lease (IFRS 16 B58(a))."
        if errs:
            return None, errs
        rate = (last.rate or {}).get("value") or "0"  # 68: the head lease's discount rate
        given = smes_class[:2] if smes_class else None
        rec = sublease.record(s, eff, terms, str(rate), D(major_part_pct), smes_basis or (sublease.SHORT_TERM_BASIS if short_term else ""), given)
        if smes_basis or smes_class:
            rec["framework"] = sme.SMES
        if smes_class and rec["classification"] == "finance":  # 20.17: at the rate implicit in the sublease
            rec["rate"], rec["fairValue"] = str(smes_class[2]), str(D(s["fairValue"]))
            if D(s.get("residualValue") or "0"):
                rec["residualValue"] = str(D(s["residualValue"]))
        frac = None if rec["classification"] == "operating" else sublease.rou_fraction(rec, subs)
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
    s_ = slb.facts(terms)
    if ev["event"] == "termination" and s_ is not None and not s_["isSale"] and ev.get("slbEnd"):  # what happened to the asset (103)
        e = ev["slbEnd"] if isinstance(ev["slbEnd"], dict) else {}
        terms["saleLeaseback"] = {**s_, "ended": {k: str(e[k]).strip() for k in ("outcome", "carryingAmount", "carryingRate") if e.get(k) not in (None, "")}}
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


async def capitalise(conn: Any, lease: Any, vs: list[Any], ev: dict[str, Any], major: Any, exemption: str) -> tuple[Any, dict[str, str]] | None:
    """A change after which an expensed lease no longer qualifies: the version that puts it on the balance sheet from that
    day, or None when the lease stays expensed. A short-term lease is a new lease when it is modified or its term changes
    (IFRS 16.7), so it has to be short-term again from then; a low-value lease stops qualifying when it is sublet (B7).
    The rate is the one given, or the company's for the time left."""
    last = chain_of(vs)[-1]
    eff, kind = ev.get("effectiveDate") or "", ev.get("event")
    if exemption == "none" or not is_iso_date(eff) or eff <= last.terms["commencementDate"]:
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
        if (payload.event or {}).get("event") == impairment.EVENT:
            return await impairment_preview(conn, payload, lease, vs)
        if await sme.framework_of(conn, payload.tenantId) == sme.SMES and not sme.financing(ch[0].terms):  # a loan from the buyer (23.51) is booked as IFRS 16.103 books it
            return await smes_preview(conn, payload, lease, vs)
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
            before, after, deferred = segment_inputs(ch), segment_inputs([*ch, v]), D(0)
            released = D(0)
            if (slb.facts(ch[0].terms) or {}).get("isSale"):  # less what repays the buyer, and what is still deferred
                dc = await day_count(conn, payload.tenantId)
                sale, before = slb.followed(before, dc)
                deferred = slb.deferred_left(sale, before, after[-1]["start"])
                sale, after = slb.followed(after, dc)
                released = sale.steps[-1][2] if sale.steps and sale.steps[-1][0][0] == after[-1]["start"] else D(0)
            return {"errors": {}, "ok": True, "segment": None, "journals": [], "draft": draft_of(v),
                    "expense": {**exempt_impact(before, after, deferred), **({"loanReleased": s2(released)} if released else {})}}
        if exemption != "none":  # an operating sublease of a short-term lease (B58(a)): nothing leaves the books
            rec = v.terms["subleases"][-1]
            return {"errors": {}, "ok": True, "segment": None, "journals": [], "draft": draft_of(v),
                    "sublease": {**rec, "netInvestment": "0.00", "gain": "0.00", "rouDerecognised": "0.00"}}
        c = compute(segment_inputs([*ch, v]), await day_count(conn, payload.tenantId))
    month = month_key(v.effective_date.isoformat())
    seg = c.segments[-1].to_json()
    return {
        "errors": {},
        "ok": c.ok,
        "segment": seg,
        "journals": [j for j in c.journals if j["month"] == month and j["kind"] in (*(("initial",) if moved else ()), "remeasurement", "derecognition", "slb_change", "slb_sold", "sublease_initial", "sublease_end")],
        **({"slbEnd": slb_end_preview(c, v, month)} if v.event == "termination" and slb.facts(v.terms) and not slb.facts(v.terms)["isSale"] else {}),
        "draft": draft_of(v),
        **({"sublease": {**sublease_preview(c, v, month), **({"headLiability": s2(c.segments[0].L0), "headRou": s2(c.segments[0].R0)} if moved else {})}} if v.event == "sublease" else {}),
        **({"sublease": end_preview(c.rows, v)} if v.event == "sublease_end" else {}),
    }


def slb_end_preview(c: Any, v: Any, month: str) -> dict[str, Any]:
    """Ending early a transfer that wasn't a sale: the loan that goes, what was paid, and the gain or loss."""
    row = next((r for r in c.rows if r["month"] == month), {})
    sold = slb.ended_sold(v.terms)
    return {"outcome": "sold" if sold else "kept", "loan": s2(c.segments[-1].slb_released), "paid": s2(c.segments[-1].penalty),
            "carryingAmount": s2(slb.carrying(sold)[0]) if sold else None,
            "gain": row.get("slbGain") if sold else row.get("gainLoss")}


async def smes_preview(conn: Any, payload: LeasesEventPreviewPayload, lease: Any, vs: list[Any]) -> dict[str, Any]:
    """A change under IFRS for SMEs Section 20. An operating lease has nothing on the balance sheet, so only its expense
    changes, from the date of the change; on a finance lease an index change is contingent rent (20.11)."""
    empty = {"ok": False, "segment": None, "journals": [], "draft": None}
    ch, ev = chain_of(vs), payload.event or {}
    treatment = await sme.treatment_of(conn, lease.id)  # what the books say: a lease entered as short-term can be a finance lease since
    operating = treatment.startswith("operating") if treatment else exemption_of(ch[-1].assessment) != "none"
    row = await sme.decision_of(conn, payload.tenantId, lease.id)
    basis, given = None, None
    if ev.get("event") == "sublease" and is_iso_date(ev.get("effectiveDate") or "") and not sublease.errors(
            ev.get("sublease") or {}, ev["effectiveDate"], ch[-1].terms, ch[-1].terms.get("subleases") or []):
        s = ev.get("sublease") or {}
        if operating and s.get("classification") == "finance":
            return {**empty, "errors": {"classification": sme.OPERATING_BASIS}}
        try:
            fair = D(s.get("fairValue") or "0")
        except ArithmeticError:
            return {**empty, "errors": {"fairValue": "Enter what the part you sublet is worth as a number."}}
        try:
            resid = D(s.get("residualValue") or "0")
        except ArithmeticError:
            resid = D(-1)
        if resid < 0:
            return {**empty, "errors": {"residualValue": "Enter what it will be worth when it comes back as a number, or leave it empty."}}
        if resid and not operating and s["endDate"] >= ch[-1].terms["endDate"]:
            return {**empty, "errors": {"residualValue": ("The sublease runs to the end of your own lease, so nothing comes back to you: "
                                                          "what is left goes back to your landlord. Leave this empty.")}}
        implicit = None
        if not operating and fair > 0:  # the rate at which the rent and what comes back are worth the fair value (20.17)
            implicit = sublease.implicit_rate(s, ev["effectiveDate"], ch[-1].terms["commencementDate"], fair, await day_count(conn, payload.tenantId))
        suggested, why, err = sme.sublease_class(s, ev["effectiveDate"], ch[-1].terms, (ch[-1].rate or {}).get("value"), operating, dict((row.facts or {}) if row is not None else {}),
                                                 await rules.params(conn, "sme_lease_classification", ch[0].terms["commencementDate"]),
                                                 implicit if implicit is not None else (D(0) if fair > 0 else None))
        if err:
            return {**empty, "errors": {"sublease": err}}
        if operating:
            basis = why
        else:
            if (s.get("classification") or suggested) == "finance":
                if fair <= 0:
                    return {**empty, "errors": {"fairValue": ("This sublease is a finance lease. It is measured at the rate implicit in it (IFRS for SMEs 20.17), which Komputy works out "
                                                              "from what the part you sublet is worth on the day it starts: enter that fair value.")}}
                if implicit is None:
                    return {**empty, "errors": {"fairValue": ("The rent they pay" + (" and what comes back at the end add" if resid else " adds") + " up to no more than that, so the rate "
                                                              "in the sublease would be nil or less. Check the fair value. If what you sublet will still be worth something when it "
                                                              "comes back, enter that too (its unguaranteed residual value, IFRS for SMEs 20.17(b)).")}}
            given = (suggested, why, implicit)
    v, errs = event_version(vs, ev, 75, "operating" if operating else "none", basis, given)
    if v is not None and not operating and v.event in ("term", "modification") and not (v.rate or {}).get("value"):
        v.rate = await revised_rate(conn, lease, v)
    errs = errs or await validate_version(conn, lease, v, vs)
    if errs:
        return {**empty, "errors": errs}
    out = {"errors": {}, "ok": True, "segment": None, "journals": [], "draft": draft_of(v)}
    rec = sme.event_sublease(v)
    if rec is not None and not operating and sme.sme_finance(rec):  # it takes its share of the asset off the books, or gives it back
        dc = await day_count(conn, payload.tenantId)
        c = compute(sme.own_inputs([*ch, v], row, dc), dc)
        month = month_key(v.effective_date.isoformat())
        js = [j for j in c.journals if j["month"] == month and j["kind"] in ("derecognition", "sublease_initial", "sublease_end")]
        return {**out, "ok": c.ok, "journals": js, "sublease": sublease_preview(c, v, month) if v.event == "sublease" else end_preview(c.rows, v)}
    if v.event == "sublease":
        return {**out, "sublease": {**v.terms["subleases"][-1], "netInvestment": "0.00", "gain": "0.00", "rouDerecognised": "0.00"}}
    if v.event == "sublease_end":
        return {**out, "sublease": end_preview(sublease.exempt_books(sme.let_out(v.terms))[0], v)}
    if operating:
        return {**out, "expense": exempt_impact(sme.operating_inputs(ch, row), sme.operating_inputs([*ch, v], row))}
    dc = await day_count(conn, payload.tenantId)
    c = compute(sme.with_change(ch, v, row, dc), dc)
    seg, month = c.segments[-1].to_json(), month_key(v.effective_date.isoformat())
    if v.event == "index":  # the change is still recorded, so the payments and the expense follow it
        keep = {"L0": seg["liabBefore"], "R0": seg["rouBefore"], "liabAdj": "0.00", "rouAdj": "0.00", "derecLiab": "0.00", "derecRou": "0.00", "gainLoss": "0.00"}
        return {**out, "ok": c.ok, "segment": {**seg, **keep}}
    return {**out, "ok": c.ok, "segment": seg, "journals": [j for j in c.journals if j["month"] == month and j["kind"] in ("remeasurement", "derecognition")]}


async def impairment_preview(conn: Any, payload: LeasesEventPreviewPayload, lease: Any, vs: list[Any]) -> dict[str, Any]:
    """The leased asset is worth less than its carrying amount, or an earlier loss is taken back (IFRS 16.33, IAS 36;
    IFRS for SMEs 20.12, Section 27). Nothing changes in what is owed."""
    empty = {"ok": False, "segment": None, "journals": [], "draft": None}
    ch, ev, dc = chain_of(vs), payload.event or {}, await day_count(conn, payload.tenantId)
    last, eff = ch[-1], ev.get("effectiveDate") or ""
    if not is_iso_date(eff):
        return {**empty, "errors": {"effectiveDate": "Choose the date you tested the asset on."}}
    since = last.effective_date.isoformat() if len(ch) > 1 else last.terms["commencementDate"]
    if eff < since:
        return {**empty, "errors": {"effectiveDate": f"The lease last changed on {since}. Choose that day or a later one."}}
    if eff > last.terms["endDate"]:
        return {**empty, "errors": {"effectiveDate": "Must be within the lease term."}}
    smes = await sme.framework_of(conn, payload.tenantId) == sme.SMES
    if smes:
        treatment = await sme.treatment_of(conn, lease.id)
        if treatment.startswith("operating") if treatment else exemption_of(last.assessment) != "none":
            return {**empty, "errors": {"event": "This is an operating lease: its rent is expensed and there is no asset on the balance sheet to write down (IFRS for SMEs 20.15)."}}
        base = sme.own_inputs(ch, await sme.decision_of(conn, payload.tenantId, lease.id), dc)
    else:
        if exemption_of(last.assessment) != "none":
            return {**empty, "errors": {"event": "This lease is expensed, so there is no asset on the balance sheet to write down (IFRS 16.6)."}}
        base = segment_inputs(ch)
    ent = await entity_of(conn, payload.tenantId)
    functional = (ent.currency if ent else "") or lease.currency
    rate = None
    if lease.currency != functional:  # the asset is in the books at its historical rate, so what it is worth is compared there
        fxv = in_force(await setup_versions(conn, payload.tenantId, "fx"))
        rates = fx.rates_of(fxv.data if fxv else None).get(lease.currency, {})

        def rate(inputs: list[dict[str, Any]]) -> Any:
            return fx.asset_rate(compute(inputs, dc).journals, rates, month_key(eff), lease.currency)
    try:
        rec, errs = impairment.measure(ev.get("impairment") or {}, base, eff, dc, rate, functional)
    except fx.MissingRate as e:
        return {**empty, "errors": {"impairment": f"This lease is in {e.currency} and your books are in {functional}. Add the {e.currency} rate for {e.month} in Settings first."}}
    if rec is None:
        return {**empty, "errors": errs}
    terms = copy.deepcopy(last.terms)
    terms["impairments"] = [*(terms.get("impairments") or []), rec]
    v = version_ns(n=len(vs) + 1, event=impairment.EVENT, effective_date=date.fromisoformat(eff), reason=(ev.get("reason") or "").strip(),
                   terms=terms, assessment=copy.deepcopy(last.assessment), rate=last.rate)
    errs = await validate_version(conn, lease, v, vs)
    if errs:
        return {**empty, "errors": errs}
    mine = segment_inputs([last, v])[1:]
    c = compute([*base, *(sme.plain(mine) if smes else mine)], dc)
    return {
        "errors": {}, "ok": c.ok, "segment": c.segments[-1].to_json(), "draft": draft_of(v), "impairment": rec,
        "journals": [j for j in c.journals if j["month"] == month_key(eff) and j["kind"] == "impairment"],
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
