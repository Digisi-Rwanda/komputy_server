"""Deterministic checks shared by the sheet, contract and form paths: normalize values, add issues, lower confidence."""

import itertools
import re
from datetime import date, datetime, timedelta
from decimal import Decimal, InvalidOperation
from typing import Any

from komputy_workers.leases.intake import ARRAYS, FIELDS, KIND, LABEL, OPTIONS, val

_DATE_FORMATS = ("%Y-%m-%d", "%d/%m/%Y", "%d.%m.%Y", "%d-%m-%Y", "%d %B %Y", "%d %b %Y", "%B %d, %Y", "%b %d, %Y", "%Y/%m/%d")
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


def check(fields: dict[str, dict], arrays: dict[str, list], text: str | None = None, currency: str | None = None) -> tuple[list[dict], str]:
    """Normalizes fields/arrays in place. Returns (issues, status)."""
    issues: list[dict[str, Any]] = []
    for k, f in fields.items():
        if k in KIND:
            _fix(f, KIND[k], OPTIONS.get(k), k, issues)
    for name, rows in arrays.items():
        for i, row in enumerate(rows):
            for k, f in row.items():
                if k in ARRAYS.get(name, {}):
                    kind, opts = ARRAYS[name][k]
                    _fix(f, kind, opts, f"{name}[{i}].{k}", issues)

    # evidence: the quote must be in the document text
    if text is not None:
        hay = norm_text(text)
        every = [(k, f) for k, f in fields.items()] + [
            (f"{n}[{i}].{k}", f) for n, rows in arrays.items() for i, r in enumerate(rows) for k, f in r.items()
        ]
        for path, f in every:
            q = f.get("quote")
            if f.get("source") == "ai" and f.get("value") is not None and q and norm_text(q) not in hay:
                _downgrade(f)
                issues.append({"field": path, "level": "warning", "message": "The quoted text wasn't found in the contract. Check the value."})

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
            issues.append({"field": "currency", "level": "error", "message": f"Only {currency} leases are supported (got {cur})."})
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

    errors = any(i["level"] == "error" for i in issues)
    low = any(
        f.get("confidence") == "low" and f.get("source") != "user"
        for f in [*fields.values(), *(f for rows in arrays.values() for r in rows for f in r.values())]
    )
    warn = any(i["level"] == "warning" for i in issues)
    return issues, "error" if errors else "needs_review" if (low or warn) else "ready"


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


__all__ = ["LABEL", "check", "coverage", "norm_text", "to_date", "to_money"]
