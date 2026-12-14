"""The IFRS rulebook as the engine reads it: the approved version of a provision in force on a date (ifrs_rules).

Parameters the code checks against (the short-term limit, and more as the rulebook grows) come from here, with the
values Komputy shipped with as defaults: a worker that starts before the rulebook migration, or a rule withdrawn by an
amendment, still behaves as before.
"""

from datetime import date
from typing import Any

from sqlalchemy import select, text

from komputy_workers.runtime.db import metadata

TABLES = ("ifrs_rules", "ifrs_rule_uploads")
DEFAULTS: dict[str, dict[str, Any]] = {
    "short_term_exemption": {"maxTermMonths": 12, "purchaseOptionAllowed": False},
    "low_value_exemption": {"referenceAmount": "5000", "referenceCurrency": "USD", "neverLowValueClasses": ["property", "land", "vehicles"]},
    "sublease_classification": {"majorPartPct": 75},
}


async def tables(conn: Any) -> bool:
    """Reflect the rulebook tables if the worker started before they existed. False when they don't exist yet."""
    if all(t in metadata.tables for t in TABLES):
        return True
    if (await conn.execute(text("select to_regclass('public.ifrs_rules')"))).scalar() is None:
        return False
    await conn.run_sync(lambda c: metadata.reflect(c, only=list(TABLES), extend_existing=True))
    return True


async def in_force(conn: Any, key: str, on: str) -> Any:
    """The approved version in force on `on` (YYYY-MM-DD), or None (no such rule, or withdrawn)."""
    if not await tables(conn):
        return None
    t = metadata.tables["ifrs_rules"]
    r = (await conn.execute(
        select(t).where(t.c.key == key, t.c.status == "approved", t.c.effective_from <= date.fromisoformat(on))
        .order_by(t.c.effective_from.desc(), t.c.version.desc()).limit(1)
    )).first()
    return None if r is None or r.change == "withdraw" else r


async def params(conn: Any, key: str, on: str) -> dict[str, Any]:
    r = await in_force(conn, key, on)
    return {**DEFAULTS.get(key, {}), **((r.params or {}) if r else {})}
