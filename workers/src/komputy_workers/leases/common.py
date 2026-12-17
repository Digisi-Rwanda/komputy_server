"""Shared lease helpers, ported from komputy_server apps/leases/{common,service}.py onto SQLAlchemy Core.

Reflected rows expose snake_case attributes like the original ORM models, so the logic reads the same.
"""

from __future__ import annotations

import hashlib
import json
from datetime import UTC, date, datetime
from decimal import Decimal, InvalidOperation
from types import SimpleNamespace
from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncConnection
from ulid import ULID

from komputy_workers.leases.domain import slb
from komputy_workers.leases.domain.dates import add_days, is_iso_date, months_between
from komputy_workers.runtime import events
from komputy_workers.runtime.config import settings
from komputy_workers.runtime.db import table
from komputy_workers.runtime.errors import UserFacingError

PENDING = ("draft", "in_review", "returned")
ASSET_CLASSES = ("property", "vehicles", "equipment", "it", "land")


def invalid(msg: str) -> UserFacingError:
    return UserFacingError("LEASE_INVALID", msg)


def new_id() -> str:
    return str(ULID())


def now() -> datetime:
    return datetime.now(UTC)


def today() -> str:
    return date.today().isoformat()


def D(v: Any) -> Decimal:
    try:
        return Decimal(str(v)) if v not in (None, "") else Decimal(0)
    except InvalidOperation as e:
        raise invalid(f"“{v}” isn't a number.") from e


def checksum(obj: Any) -> str:
    return hashlib.sha256(json.dumps(obj, sort_keys=True, default=str).encode()).hexdigest()


async def _recipients(conn: AsyncConnection, tenant_id: str, to: str | list[str]) -> list[str]:
    """Nest NotificationsService.recipients: ids, '*' every active member, '*reviewer' leases reviewers/posters + admins."""
    if not isinstance(to, str) or not to.startswith("*"):
        return [to] if isinstance(to, str) else list(to)
    mt, sr = table("tenant_memberships"), table("member_service_roles")
    rows = (
        await conn.execute(
            select(mt.c.user_id, mt.c.workspace_role, sr.c.role)
            .select_from(mt.outerjoin(sr, (sr.c.membership_id == mt.c.id) & (sr.c.service == "leases")))
            .where(mt.c.tenant_id == tenant_id, mt.c.status == "active")
        )
    ).all()
    keep = lambda r: to == "*" or r.workspace_role in ("owner", "admin") or r.role in ("reviewer", "poster")  # noqa: E731
    return list(dict.fromkeys(r.user_id for r in rows if keep(r)))


async def notify(conn: AsyncConnection, tenant_id: str, to: str | list[str], title: str, body: str, href: str) -> None:
    """CM:134 in the caller's tx: in-app rows + email for the leases "approvals" event (Nest notify-events.channels:
    on by default for app and email, urgent so no digest; the app row is dropped when the person muted "leases")."""
    ids = await _recipients(conn, tenant_id, to)
    if not ids:
        return
    pt, ut = table("notification_preferences"), table("users")
    prefs = {p.user_id: p for p in (await conn.execute(select(pt).where(pt.c.user_id.in_(ids)))).all()}
    emails = dict((await conn.execute(select(ut.c.id, ut.c.email).where(ut.c.id.in_(ids)))).all())
    url = f"{settings.APP_URL.rstrip('/')}{href}"
    for uid in ids:
        p = prefs.get(uid)
        m = (p.matrix if p else None) or {}
        if m.get("approvals:app", True) and not (p and "leases" in (p.muted_kinds or [])):
            await conn.execute(
                table("user_notifications")
                .insert()
                .values(
                    id=new_id(),
                    user_id=uid,
                    tenant_id=tenant_id,
                    kind="leases",
                    is_read=False,
                    title=title[:255],
                    body=body,
                    href=href,
                    action="Open",
                )
            )
            await events.publish(
                tenant_id, "notifications.new", {}, user_id=uid
            )  # shortcut: hint sent before commit; the bell refetches anyway
        if m.get("approvals:email", True) and emails.get(uid):
            eid = new_id()
            message = {
                "preview": title,
                "headline": title,
                "paragraphs": [body] if body else [],
                "cta": {"label": "Open", "href": url},
            }
            await conn.execute(
                table("email_outbox")
                .insert()
                .values(
                    id=eid,
                    task_name="message",
                    payload={"to": emails[uid], "data": {"subject": title, "message": message}},
                    status="pending",
                )
            )
            await events.outbox_add(conn, "email.send", {"emailId": eid})


# ─── Setup lookups ─────────────────────────────────────────────────────────


async def entity_of(conn: AsyncConnection, tenant_id: str, lock: bool = False) -> Any:
    t = table("lease_entities")
    q = select(t).where(t.c.tenant_id == tenant_id)
    return (await conn.execute(q.with_for_update() if lock else q)).first()


async def setup_versions(conn: AsyncConnection, tenant_id: str, kind: str | None = None) -> list[Any]:
    t = table("lease_setup_versions")
    q = select(t).where(t.c.tenant_id == tenant_id)
    if kind:
        q = q.where(t.c.kind == kind)
    return list((await conn.execute(q.order_by(t.c.version))).all())


def in_force(versions: list[Any], on: str | None = None) -> Any:
    """Latest approved version effective on/before the date, else the first approved one."""
    ok = [v for v in versions if v.status == "approved"]
    d = on or today()
    eff = [v for v in ok if v.effective_from.isoformat() <= d]
    return eff[-1] if eff else (ok[0] if ok else None)


async def day_count(conn: AsyncConnection, tenant_id: str) -> str:
    p = in_force(await setup_versions(conn, tenant_id, "policies"))
    return (p.data.get("dayCount") if p else None) or "periodic"


def curve_rate(curve: Any, currency: str, term_years: float) -> str | None:
    """Linear interpolation on the curve for the currency; flat beyond the ends."""
    pts = sorted(
        (p for p in (curve.data.get("points") if curve else []) or [] if p["currency"] == currency),
        key=lambda p: p["termYears"],
    )
    if not pts:
        return None
    if term_years <= pts[0]["termYears"]:
        return str(pts[0]["rate"])
    if term_years >= pts[-1]["termYears"]:
        return str(pts[-1]["rate"])
    i = next(i for i, p in enumerate(pts) if p["termYears"] >= term_years)
    a, b = pts[i - 1], pts[i]
    w = Decimal(str(term_years - a["termYears"])) / Decimal(str(b["termYears"] - a["termYears"]))
    return str(
        (Decimal(str(a["rate"])) + (Decimal(str(b["rate"])) - Decimal(str(a["rate"]))) * w).quantize(
            Decimal("0.000001")
        )
    )


def term_years(frm: str, end_date: str) -> float:
    return round(float(months_between(frm, add_days(end_date, 1))) / 12, 2)


async def revised_rate(conn: Any, lease: Any, v: Any) -> dict[str, Any]:
    """No rate given for a modification or term change: the curve rate in force on the effective date for the remaining
    term (IFRS 16.39-40 and 45 remeasure with a revised rate at that date)."""
    eff = v.effective_date.isoformat()
    curve = in_force(await setup_versions(conn, lease.tenant_id, "curves"), eff)
    yrs = term_years(eff, v.terms["endDate"])
    return {"value": curve_rate(curve, lease.currency, yrs) or "", "source": "curve", "curveVersion": curve.version if curve else None, "termYears": yrs}


async def locked_keys(conn: AsyncConnection, tenant_id: str) -> set[str]:
    t = table("lease_periods")
    return set(
        (await conn.execute(select(t.c.key).where(t.c.tenant_id == tenant_id, t.c.status == "locked"))).scalars()
    )


# ─── Leases / versions ─────────────────────────────────────────────────────


async def load(conn: AsyncConnection, tenant_id: str, lease_id: str, lock: bool = False) -> tuple[Any, list[Any]]:
    lt, vt = table("leases"), table("lease_versions")
    q = select(lt).where(lt.c.tenant_id == tenant_id, lt.c.id == lease_id)
    lease = (await conn.execute(q.with_for_update() if lock else q)).first()
    if lease is None:
        raise UserFacingError("LEASE_NOT_FOUND", "Lease not found.")
    vs = list((await conn.execute(select(vt).where(vt.c.lease_id == lease_id).order_by(vt.c.n))).all())
    return lease, vs


def chain_of(vs: list[Any]) -> list[Any]:
    return [v for v in vs if v.status == "approved"]


def pending_of(vs: list[Any]) -> Any:
    return next((v for v in vs if v.status in PENDING), None)


def exemption_of(a: dict[str, Any] | None) -> str:
    """none | short_term | low_value. Drafts saved by the lease form before December 2026 wrote short-term / low-value."""
    return str((a or {}).get("exemption") or "none").replace("-", "_")


def is_exempt(v: Any) -> bool:
    return bool(v) and exemption_of(v.assessment) != "none"


def moved_index(chain: list[Any]) -> int | None:
    """Where an expensed lease went onto the balance sheet (IFRS 16.7), in its approved versions."""
    return next((i for i in range(1, len(chain)) if is_exempt(chain[i - 1]) and not is_exempt(chain[i])), None)


def segment_inputs(versions: list[Any]) -> list[dict[str, Any]]:
    out = []
    moved = moved_index(versions)
    for i, v in enumerate(versions):
        out.append(
            {
                "start": v.terms["commencementDate"] if i == 0 else v.effective_date.isoformat(),
                "terms": v.terms,
                "rate": (v.rate or {}).get("value") or "0",
                "event": "initial" if i == 0 else v.event,
                "scopeDecrease": str(v.scope_decrease) if v.scope_decrease is not None else None,
                "terminationPenalty": str(v.termination_penalty) if v.termination_penalty is not None else None,
                **({"capitalised": True} if i == moved else {}),
            }
        )
    return out


def version_ns(**kw: Any) -> SimpleNamespace:
    """An unsaved version with the attributes validate_version / segment_inputs read."""
    base = {
        "status": "draft",
        "scope_decrease": None,
        "termination_penalty": None,
        "reason": "",
        "effective_date": None,
    }
    return SimpleNamespace(**{**base, **kw})


async def short_term_errors(conn: AsyncConnection, cd: str, ed: str, a: dict[str, Any]) -> dict[str, str]:
    """IFRS 16 Appendix A, as the rulebook in force at commencement states it: a short term, and no purchase option."""
    from komputy_workers.leases.rules import params

    p = await params(conn, "short_term_exemption", cd)
    months = months_between(cd, add_days(ed, 1))
    if months > D(p["maxTermMonths"]):
        return {"exemption": f"A short-term lease runs {p['maxTermMonths']} months or less (IFRS 16 Appendix A). This one runs {months:.1f} months."}
    if not p.get("purchaseOptionAllowed") and (a.get("purchaseOption") or {}).get("exists"):
        return {"exemption": "A lease with a purchase option can't be short-term (IFRS 16 Appendix A)."}
    return {}


async def exempt_change_errors(conn: AsyncConnection, v: Any, eff: str) -> dict[str, str]:
    """A change to a lease that stays expensed. A modified or extended short-term lease is a new lease from that date
    (IFRS 16.7), so it has to be short-term again, counted from then (events.capitalise moves one that isn't onto the
    balance sheet). An index-linked rent change was agreed at the start (no new
    lease), and a low-value asset stays one whatever the term."""
    t = v.terms or {}
    end = t.get("endDate")
    if v.event == "termination" or not is_iso_date(eff) or not is_iso_date(end):
        return {}
    if end < eff:
        return {"endDate": "The new end date is before the date of the change. To stop the lease then, record it as ended early."}
    if exemption_of(v.assessment) == "short_term" and v.event in ("term", "modification"):
        errs = await short_term_errors(conn, eff, end, v.assessment or {})
        if errs:
            return {"endDate": (f"This change makes it a new lease from {eff} (IFRS 16.7), and it no longer qualifies to be expensed. "
                                f"{errs['exemption']} Record the change on the lease's own page: Komputy then puts the lease on the balance sheet from that day.")}
    return {}


CLASS_NAMES = {"property": "a building or office", "land": "land", "vehicles": "a vehicle", "equipment": "equipment", "it": "IT equipment"}


def _to_functional(amount: Decimal, currency: str, functional: str, rates: dict[str, dict[str, tuple[Decimal, Decimal]]], month: str) -> Decimal | None:
    """At the closing rate of `month`, or the latest month before it with one. None when no rate is held."""
    if currency == functional:
        return amount
    held = [m for m in (rates.get(currency) or {}) if m <= month]
    return amount * rates[currency][max(held)][0] if held else None


def low_value_issue(p: dict[str, Any], asset_class: str, value_new: Any, currency: str, functional: str,
                    rates: dict[str, dict[str, tuple[Decimal, Decimal]]], month: str) -> str | None:
    """IFRS 16.B3-B8 and BC100, as the rulebook in force at commencement states them: classes that are never low value,
    and the value of the asset when new against the reference amount. The value is compared only when both currencies
    can be brought into the functional currency."""
    if asset_class in (p.get("neverLowValueClasses") or []):
        return (f"{CLASS_NAMES.get(asset_class, asset_class).capitalize()} is never a low-value asset (IFRS 16.B6 and BC100): "
                "choose No, or Short if it runs 12 months or less.")
    try:
        value = D(str(value_new).replace(",", "")) if str(value_new or "").strip() else None
    except (InvalidOperation, ValueError, UserFacingError):
        return "Enter the value of the asset when new as a number."
    if value is None:
        return None
    ref, ref_cur = D(p.get("referenceAmount") or "0"), str(p.get("referenceCurrency") or functional).upper()
    v_f, r_f = _to_functional(value, currency, functional, rates, month), _to_functional(ref, ref_cur, functional, rates, month)
    if v_f is None or r_f is None or r_f <= 0 or v_f <= r_f:
        return None
    return (f"New, this asset is worth {value:,.2f} {currency}, more than the {ref:,.0f} {ref_cur} the rulebook takes as "
            "low value (IFRS 16.BC100). Record it as a normal lease.")


async def low_value_errors(conn: AsyncConnection, tenant_id: str, cd: str, asset_class: str, currency: str, a: dict[str, Any]) -> dict[str, str]:
    from komputy_workers.leases import fx
    from komputy_workers.leases.rules import params

    p = await params(conn, "low_value_exemption", cd)
    ent = await entity_of(conn, tenant_id)
    functional = (ent.currency if ent else "") or currency
    fxv = in_force(await setup_versions(conn, tenant_id, "fx"), cd)
    msg = low_value_issue(p, asset_class, a.get("valueWhenNew"), currency, functional, fx.rates_of(fxv.data if fxv else None), cd[:7])
    return {"exemption": msg} if msg else {}


async def smes(conn: AsyncConnection, tenant_id: str) -> bool:
    """IFRS for SMEs has no short-term exemption, so its 12 months don't limit a change."""
    from komputy_workers.leases.sme import SMES, framework_of

    return await framework_of(conn, tenant_id) == SMES


async def validate_version(conn: AsyncConnection, lease: Any, v: Any, vs: list[Any]) -> dict[str, str]:
    """S:461-540, same keys and messages as the web wizard."""
    e: dict[str, str] = {}
    t = v.terms or {}
    ent = await entity_of(conn, lease.tenant_id)
    if not (lease.name or "").strip():
        e["name"] = "Give the lease a name."
    if not lease.counterparty_id:
        e["counterpartyId"] = "Choose the lessor."
    cd, ed = t.get("commencementDate"), t.get("endDate")
    if not is_iso_date(cd):
        e["commencementDate"] = "Commencement date is required."
    if not is_iso_date(ed):
        e["endDate"] = "End date is required."
    if is_iso_date(cd) and is_iso_date(ed) and ed <= cd:  # pyright: ignore[reportOptionalOperand]
        e["endDate"] = "End date must be after commencement."
    if not (lease.currency or "").strip() or len(lease.currency) != 3:
        e["currency"] = "Pick the currency the rent is paid in."
    r = t.get("paymentRule")
    if (not r or not r.get("amount")) and not t.get("manualLines"):
        e["amount"] = "Add the payment amount or at least one payment line."
    if r and r.get("amount") and D(r["amount"]) <= 0:
        e["amount"] = "Payment must be more than zero."
    if r:
        if r.get("frequency") not in ("monthly", "quarterly", "semiannual", "annual"):
            e["amount"] = "Unknown payment frequency."
        if r.get("timing") not in ("advance", "arrears"):
            e["amount"] = "Unknown payment timing."
        if int(r.get("rentFreeMonths") or 0) < 0:
            e["rentFreeMonths"] = "Can't be negative."
    for i, ml in enumerate(t.get("manualLines") or []):
        if not is_iso_date(ml.get("date")):
            e[f"line{i}"] = f"Line {i + 1}: date is required."
        if not ml.get("amount") or D(ml["amount"]) == 0:
            e[f"line{i}"] = f"Line {i + 1}: amount is required."
    exempt = is_exempt(v)
    needs_rate = not exempt  # an exempt leaseback still needs one: what the leaseback is worth splits the gain (100(a))
    if v.event == "initial" and slb.facts(t) is not None:
        e.update(slb.errors(t))
        s_ = slb.facts(t) or {}
        if exempt and not s_.get("isSale"):
            e["slb"] = ("When the transfer isn't a sale there is no leaseback to exempt: the asset stays on your books and the rent "
                        "repays the proceeds (IFRS 16.103). Answer No to the short-term or low-value question.")
        if ent and lease.currency != ent.currency:  # IAS 21.21: the carrying amount stays in the functional currency
            if s_.get("isSale") and not D(s_.get("carryingRate")) > 0:
                e["slbRate"] = f"Enter the exchange rate on the date of sale: {ent.currency} for one {lease.currency}."
        elif D(s_.get("carryingRate")):
            e["slbRate"] = "The rent is in your own currency, so leave the exchange rate empty."
        from komputy_workers.leases.sme import SMES, framework_of

        if await framework_of(conn, lease.tenant_id) == SMES:  # Section 20: a sale; the leaseback's class decides the profit
            s = slb.facts(t) or {}
            if s.get("isSale") and D(s.get("repurchasePrice")) > 0:
                e["slb"] = ("You can buy the asset back, so you keep control of it and the buyer never gets it (IFRS for SMEs 23.51): it isn't a sale. "
                            "Answer No to whether it was a sale. The asset stays in your books and the proceeds are a loan the rent and the repurchase price repay.")
            elif not s.get("isSale") and not D(s.get("repurchasePrice")) > 0:
                e["slb"] = ("Under IFRS for SMEs the sale is recognised (20.32) unless you can buy the asset back (23.51): only whether the leaseback is a finance "
                            "or operating lease changes the profit. Answer Yes, or enter the repurchase price.")
        elif exempt and s_.get("isSale"):
            needs_rate = True
    if v.event == "termination" and (slb.facts(t) or {}).get("isSale") is False:
        e.update(slb.end_errors((slb.facts(t) or {}).get("ended"), bool(ent and lease.currency != ent.currency)))
    rate = v.rate or {}
    if needs_rate:
        if not rate.get("value"):
            e["rate"] = "Discount rate is required."
        elif D(rate["value"]) <= 0 or D(rate["value"]) > Decimal("0.4"):
            e["rate"] = "Rate must be between 0% and 40%."
        if rate.get("source") in ("override", "implicit") and not (rate.get("reason") or "").strip():
            e["rateReason"] = "Explain why the curve rate isn't used."
    a = v.assessment or {}
    if v.event == "initial":
        if a.get("identifiedAsset") is None:
            e["identifiedAsset"] = "Answer this question."
        if a.get("rightToControl") is None:
            e["rightToControl"] = "Answer this question."
        if a.get("identifiedAsset") is False or a.get("rightToControl") is False:
            e["notLease"] = "This contract doesn't contain a lease. Discard the draft or change the answers."
        if a.get("exemption") is None:
            e["exemption"] = "Answer this question."
        if exempt and not (a.get("exemptionRationale") or "").strip():
            e["exemptionRationale"] = "Explain why the exemption applies."
        if exemption_of(a) == "short_term" and is_iso_date(cd) and is_iso_date(ed):
            e.update(await short_term_errors(conn, cd, ed, a))  # pyright: ignore[reportArgumentType]
        if exemption_of(a) == "low_value" and is_iso_date(cd):
            e.update(await low_value_errors(conn, lease.tenant_id, cd, lease.asset_class, (lease.currency or "").upper(), a))  # pyright: ignore[reportArgumentType]
        for i, o in enumerate(a.get("options") or []):
            if o.get("reasonablyCertain") is None:
                e[f"option{i}"] = "Say whether this option is reasonably certain."
            elif not (o.get("rationale") or "").strip():
                e[f"option{i}"] = "Give a rationale."
        po = a.get("purchaseOption") or {}
        if po.get("exists") and po.get("reasonablyCertain") is None:
            e["purchaseOption"] = "Say whether the purchase option is reasonably certain."
    else:
        ch = chain_of(vs)
        prev = ch[-1] if ch else None
        if prev is not None and is_exempt(prev) and not exempt and "rate" in e:
            e["rate"] = (f"This change puts the lease on the balance sheet, and there is no company discount rate for {lease.currency} over the time left. "
                         "Enter the rate here, or add it to the company rates in Settings.")
        eff = v.effective_date.isoformat() if v.effective_date else ""
        if not eff:
            e["effectiveDate"] = "Effective date is required."
        elif prev:
            prev_start = prev.effective_date.isoformat() if len(ch) > 1 else prev.terms["commencementDate"]
            # the whole space can go back on the day a sublease of it ends
            # and an asset tested at the close of a day can have had another change that day
            if eff < prev_start or (eff == prev_start and prev.event != "sublease_end" and (v.event != "impairment" or prev.event == "impairment")):
                e["effectiveDate"] = "Must be after the previous version's effective date."
            if eff > prev.terms["endDate"]:
                e["effectiveDate"] = "Must be within the lease term."
        if not (v.reason or "").strip():
            e["reason"] = "Describe the change."
        if exempt and v.event not in ("sublease", "sublease_end") and not await smes(conn, lease.tenant_id):
            e.update(await exempt_change_errors(conn, v, eff))
        # a finance sublease can take the whole asset off the books; giving all of the space back is a termination instead
        if v.scope_decrease is not None and not (0 < v.scope_decrease < 1 or (v.event == "sublease" and v.scope_decrease == 1)):
            e["scopeDecrease"] = "Enter a share between 0% and 100%."
    return e
