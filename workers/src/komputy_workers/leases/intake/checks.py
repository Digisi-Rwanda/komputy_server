"""Deterministic checks shared by the sheet, contract and form paths: normalize values, add issues, lower confidence."""

import itertools
import re
from datetime import date, datetime, timedelta
from decimal import Decimal, InvalidOperation
from typing import Any

from komputy_workers.leases.intake import (
    AMEND_KIND,
    AMEND_OPTIONS,
    ARRAYS,
    FIELDS,
    KIND,
    LABEL,
    OPTIONS,
    is_amendment,
    val,
)

_DATE_FORMATS = ("%Y-%m-%d", "%d/%m/%Y", "%d.%m.%Y", "%d-%m-%Y", "%d %B %Y", "%d %b %Y", "%B %d, %Y", "%b %d, %Y", "%B %d %Y", "%b %d %Y", "%Y/%m/%d")
_REQUIRED = {f[0] for f in FIELDS if f[3]}
_AMEND_REQUIRED = {"effective_date", "change_kind"}
_KIND, _OPTIONS = {**KIND, **AMEND_KIND}, {**OPTIONS, **AMEND_OPTIONS}
# dates as written in a quote: 1 January 2026, January 1, 2026, 01/01/2026, 2026-01-01
_DATE_IN_TEXT = re.compile(r"\d{1,2}(?:st|nd|rd|th)?\s+[A-Za-z]+,?\s+\d{4}|[A-Za-z]+\s+\d{1,2}(?:st|nd|rd|th)?,?\s+\d{4}|\d{1,2}[/.-]\d{1,2}[/.-]\d{4}|\d{4}[-/]\d{2}[-/]\d{2}")
_SYN = {
    "month": "monthly", "monthly": "monthly", "per month": "monthly", "quarter": "quarterly", "quarterly": "quarterly",
    "semi-annual": "semiannual", "semi annual": "semiannual", "semiannually": "semiannual", "half-yearly": "semiannual",
    "half yearly": "semiannual", "semiannual": "semiannual", "annual": "annual", "annually": "annual", "yearly": "annual",
    "per annum": "annual", "in advance": "advance", "advance": "advance", "in arrears": "arrears", "arrears": "arrears",
    "yes": "true", "y": "true", "true": "true", "1": "true", "no": "false", "n": "false", "false": "false", "0": "false",
    "short term": "short_term", "short-term": "short_term", "low value": "low_value", "low-value": "low_value",
    "in substance fixed": "in_substance_fixed", "in-substance fixed": "in_substance_fixed", "index linked": "index_linked",
    "cpi": "index_linked", "vehicle": "vehicles", "building": "property", "office": "property",
}


def norm_text(s: str) -> str:
    return re.sub(r"\s+", " ", s or "").strip().lower()


def to_date(s: str) -> str | None:
    s = (s or "").strip()
    if not s:
        return None
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}([ T].*)?", s):
        s = s[:10]
    if re.fullmatch(r"\d{5}(\.0)?", s):  # Excel serial
        return (date(1899, 12, 30) + timedelta(days=int(float(s)))).isoformat()
    for f in _DATE_FORMATS:
        try:
            return datetime.strptime(s, f).date().isoformat()
        except ValueError:
            continue
    return None


def to_money(s: str) -> Decimal | None:
    t = re.sub(r"[^\d.\-]", "", (s or "").replace(",", ""))
    try:
        return Decimal(t) if t not in ("", "-", ".") else None
    except InvalidOperation:
        return None


def _normalize(kind: str, opts: list[str] | None, raw: str) -> tuple[str | None, str | None]:
    """(normalized value, error message)."""
    if kind == "date":
        d = to_date(raw)
        return (d, None) if d else (None, f'"{raw}" isn\'t a valid date. Use YYYY-MM-DD.')
    if kind in ("money", "pct"):
        n = to_money(raw)
        return (str(n), None) if n is not None and n >= 0 else (None, f'"{raw}" isn\'t a valid amount.')
    if opts:
        v = _SYN.get(norm_text(raw), norm_text(raw).replace(" ", "_"))
        return (v, None) if v in opts else (None, f'"{raw}" isn\'t one of {", ".join(opts)}.')
    return raw, None


def _fix(f: dict, kind: str, opts: list[str] | None, path: str, issues: list) -> None:
    raw = f.get("value")
    if raw is None:
        return
    v, err = _normalize(kind, opts, raw)
    if err:
        issues.append({"field": path, "level": "error", "message": err})
    else:
        f["value"] = v


def _downgrade(f: dict, to: str = "low") -> None:
    if f.get("source") in ("ai", "form", "sheet"):
        f["confidence"] = to


def _in_quote(kind: str, value: str, quote: str) -> bool:
    """The (normalized) money or date value is written in the quote."""
    if kind == "money":
        n = to_money(value)
        return n is None or re.sub(r"\D", "", f"{n.normalize():f}") in re.sub(r"\D", "", quote)
    found = {to_date(re.sub(r"(?<=\d)(st|nd|rd|th)\b|,", "", d)) for d in _DATE_IN_TEXT.findall(quote)}
    return value in found


def check(
    fields: dict[str, dict], arrays: dict[str, list], text: str | None = None, currency: str | None = None, scan: bool = False
) -> tuple[list[dict], str]:
    """Normalizes fields/arrays in place. Returns (issues, status). scan: AI read page images, so quotes can't be checked."""
    issues: list[dict[str, Any]] = []
    for k, f in fields.items():
        if k in _KIND:
            _fix(f, _KIND[k], _OPTIONS.get(k), k, issues)
    for name, rows in arrays.items():
        for i, row in enumerate(rows):
            for k, f in row.items():
                if k in ARRAYS.get(name, {}):
                    kind, opts = ARRAYS[name][k]
                    _fix(f, kind, opts, f"{name}[{i}].{k}", issues)

    every = [(k, _KIND.get(k), f) for k, f in fields.items()] + [
        (f"{n}[{i}].{k}", ARRAYS.get(n, {}).get(k, (None,))[0], f) for n, rows in arrays.items() for i, r in enumerate(rows) for k, f in r.items()
    ]
    for path, _kind, f in every:
        if f.get("note") and f.get("source") != "user":
            issues.append({"field": path, "level": "warning", "message": f["note"]})
    # evidence: the quote must be in the document text, and a money or date value in the quote
    if text is not None:
        hay = norm_text(text)
        for path, kind, f in every:
            q = f.get("quote")
            if f.get("source") != "ai" or f.get("value") is None or not q:
                continue
            if norm_text(q) not in hay:
                _downgrade(f)
                issues.append({"field": path, "level": "warning", "message": "The quoted text wasn't found in the contract. Check the value."})
            elif kind in ("money", "date") and not f.get("note") and not _in_quote(kind, f["value"], q):
                _downgrade(f)
                issues.append({"field": path, "level": "warning", "message": "The value isn't written in the quoted text. Check it."})
    if scan:
        for _p, _k, f in every:
            if f.get("source") == "ai" and f.get("confidence") == "high":
                f["confidence"] = "medium"
        issues.append({"field": "document", "level": "warning", "message": "Read from a scan: the quotes can't be checked automatically."})

    if is_amendment(fields):
        issues += amend_checks(fields)
        return issues, _status(fields, arrays, issues, _AMEND_REQUIRED)

    for k, label, _g, req, _kind, _o in FIELDS:
        if req and not val(fields, k):
            issues.append({"field": k, "level": "error", "message": f"{label} is required."})

    cd, ed = val(fields, "commencement_date"), val(fields, "end_date")
    if to_date(cd) and to_date(ed) and ed <= cd:
        issues.append({"field": "end_date", "level": "error", "message": "End date must be after commencement."})
        _downgrade(fields["end_date"])

    cur = val(fields, "currency").upper()
    if cur:
        fields["currency"]["value"] = cur
        if currency and cur != currency:
            issues.append({"field": "currency", "level": "warning", "message": f"This lease is in {cur}, not {currency}. It is calculated in {cur} and translated at month-end with the exchange rates in Settings."})
        if text is not None:
            others = {c for c in re.findall(r"\b(USD|EUR|GBP|RWF|KES|UGX|TZS|ZAR|NGN|GHS|XOF|CHF|JPY|CAD|AUD)\b", text)} - {cur}
            if others:
                issues.append({"field": "currency", "level": "warning", "message": f"The contract also mentions {', '.join(sorted(others))}. Check the lease currency."})

    rate = val(fields, "discount_rate_pct")
    if rate and (r := to_money(rate)) is not None:
        if 0 < r < 1:
            issues.append({"field": "discount_rate_pct", "level": "warning", "message": f"{rate} looks like a decimal. Rates are percentages: did you mean {r * 100}%?"})
        elif r <= 0 or r > 40:
            issues.append({"field": "discount_rate_pct", "level": "error", "message": "Rate must be between 0% and 40%."})
    rf = val(fields, "rent_free_months")
    if rf and not rf.isdigit():
        issues.append({"field": "rent_free_months", "level": "error", "message": "Use a whole number of months."})
    esc = val(fields, "escalation_pct")
    if esc and ((e := to_money(esc)) is None or e <= 0 or e > 50):
        issues.append({"field": "escalation_pct", "level": "error", "message": "Rent increase must be between 0% and 50%."})
    every = val(fields, "escalation_every_months")
    if every and (not every.isdigit() or int(every) == 0):
        issues.append({"field": "escalation_every_months", "level": "error", "message": "Use a whole number of months, like 12."})
    fixed_lines = [p for p in arrays.get("payments") or [] if val(p, "kind") in ("", "fixed", "in_substance_fixed")]
    if esc and len(fixed_lines) > 1:
        issues.append({"field": "escalation_pct", "level": "warning",
                       "message": "There is a yearly increase and several rent steps. Check the increase isn't counted twice."})

    pays = arrays.get("payments") or []
    if not pays:
        issues.append({"field": "payments", "level": "error", "message": "Add at least one payment line."})
    for i, p in enumerate(pays):
        a = to_money(val(p, "amount"))
        if a is None or a <= 0:
            issues.append({"field": f"payments[{i}].amount", "level": "error", "message": "Payment amount must be more than zero."})
        if not val(p, "from"):
            issues.append({"field": f"payments[{i}].from", "level": "error", "message": "Payment start date is required."})
    issues += coverage(pays, cd, ed)
    return issues, _status(fields, arrays, issues, _REQUIRED)


def _status(fields: dict, arrays: dict, issues: list[dict], required: set[str]) -> str:
    errors = any(i["level"] == "error" for i in issues)
    low = any(
        f.get("confidence") == "low" and f.get("source") != "user"
        for f in [*fields.values(), *(f for rows in arrays.values() for r in rows for f in r.values())]
    )
    warn = any(i["level"] == "warning" for i in issues)
    # ready only when every required field is exact: high confidence, or a sheet/user value (no confidence)
    unsure = any(fields[k].get("confidence") not in (None, "high") and fields[k].get("source") != "user" for k in required if k in fields)
    return "error" if errors else "needs_review" if (low or warn or unsure) else "ready"


def amend_checks(fields: dict) -> list[dict]:
    """A change to an existing lease: when, what kind, and the values that kind needs (the engine's event inputs)."""
    out: list[dict[str, Any]] = []
    err = lambda k, m: out.append({"field": k, "level": "error", "message": m})  # noqa: E731
    eff, kind = val(fields, "effective_date"), val(fields, "change_kind")
    rent, end, cut = val(fields, "new_rent"), val(fields, "new_end_date"), val(fields, "space_reduction_pct")
    if not eff:
        err("effective_date", "When does the change take effect?")
    if not kind:
        err("change_kind", "Choose the type of change.")
    elif kind == "index" and not rent:
        err("new_rent", "Enter the new rent after the inflation (CPI) update.")
    elif kind == "term" and not end:
        err("new_end_date", "Enter the new end date.")
    elif kind == "modification" and not (rent or end or cut):
        err("change_kind", "Enter what changes: the new rent, the new end date or the space given up.")
    if rent and ((m := to_money(rent)) is None or m <= 0):
        err("new_rent", "The new rent must be more than zero.")
    if end and eff and to_date(end) and to_date(eff) and end <= eff:
        err("new_end_date", "The new end date must be after the change takes effect.")
    if cut and ((c := to_money(cut)) is None or not 0 < c < 100):
        err("space_reduction_pct", "Space given up must be between 0% and 100%.")
    pen = val(fields, "termination_penalty")
    if pen and ((p := to_money(pen)) is None or p < 0):
        err("termination_penalty", "The exit payment can't be negative.")
    return out



def coverage(pays: list[dict], cd: str, ed: str) -> list[dict]:
    """Recurring (non-variable, from < to) lines must run from commencement to end without gaps or overlaps."""
    if not (to_date(cd) and to_date(ed)):
        return []
    lines = sorted(
        (val(p, "from"), val(p, "to") or ed)
        for p in pays
        if val(p, "kind") != "variable" and to_date(val(p, "from")) and (val(p, "to") or ed) > val(p, "from")
    )
    if not lines:
        return []
    out = []
    if lines[0][0] > cd:
        out.append({"field": "payments", "level": "warning", "message": f"No payments from {cd} to {lines[0][0]}: is it rent free?"})
    for (_, t1), (f2, _) in itertools.pairwise(lines):
        nxt = (date.fromisoformat(t1) + timedelta(days=1)).isoformat()
        if f2 > nxt:
            out.append({"field": "payments", "level": "warning", "message": f"Gap in payments between {t1} and {f2}."})
        elif f2 < nxt:
            out.append({"field": "payments", "level": "warning", "message": f"Payment lines overlap around {f2}."})
    if max(t for _, t in lines) < ed:
        out.append({"field": "payments", "level": "warning", "message": f"Payments stop before the end date {ed}."})
    return out


__all__ = ["LABEL", "amend_checks", "check", "coverage", "norm_text", "to_date", "to_money"]
