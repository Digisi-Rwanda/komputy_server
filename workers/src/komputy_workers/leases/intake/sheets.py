"""Spreadsheet intake: every sheet read, columns matched (synonyms, fuzzy, value sniffing, presets), sheets joined on lease_ref."""

import difflib
import io
import json
import re
from typing import Any

from komputy_workers.leases.imports import parse_file
from komputy_workers.leases.intake import ARRAYS, FIELDS, KEYS, LABEL, OPTIONS, empty_arrays, fv
from komputy_workers.leases.intake.checks import to_date, to_money

ROLES = ("leases", "payments", "options", "components", "documents")

# header synonyms per field key ("payments.amount" = a column of the Payments role, or one inline line on a Leases sheet)
SYNONYMS: dict[str, list[str]] = {
    "lease_ref": ["lease ref", "reference", "lease id", "contract number", "contract no", "lease number", "ref", "agreement number", "lease code"],
    "name": ["lease name", "description", "asset description", "title", "contract name", "asset"],
    "entity": ["company", "company code", "legal entity", "lessee"],
    "cost_centre": ["cost center", "cost centre", "department", "profit center"],
    "asset_class": ["class", "asset type", "category", "lease type", "asset category"],
    "lessor": ["landlord", "vendor", "supplier", "counterparty", "business partner", "lessor name"],
    "location": ["site", "address", "property", "city", "premises"],
    "currency": ["ccy", "curr", "currency code", "contract currency"],
    "commencement_date": ["start date", "commencement", "lease start", "start", "valid from", "effective date", "begin date"],
    "end_date": ["expiry", "expiry date", "lease end", "end", "valid to", "termination date", "expiration date", "maturity"],
    "frequency": ["payment frequency", "frequency", "billing frequency", "interval", "periodicity"],
    "timing": ["payment timing", "in advance or arrears", "advance arrears", "timing"],
    "rent_free_months": ["rent free", "free months", "rent holiday"],
    "escalation_pct": ["escalation", "escalation %", "rent increase", "annual increase", "uplift", "increase %"],
    "escalation_every_months": ["escalation every", "increase every", "escalation frequency", "uplift every"],
    "discount_rate_pct": ["discount rate", "ibr", "incremental borrowing rate", "interest rate", "rate"],
    "initial_direct_costs": ["idc", "direct costs"],
    "incentives": ["incentives received", "lease incentives", "incentive"],
    "restoration_estimate": ["restoration", "dismantling", "make good", "asset retirement obligation", "aro"],
    "deposit": ["security deposit", "deposit amount"],
    "exemption": ["exemption", "short term or low value", "practical expedient"],
    "purchase_option_price": ["purchase option", "purchase price", "buyout price"],
    "purchase_option_certain": ["purchase reasonably certain", "purchase option certain"],
    "notes": ["comments", "remarks", "memo"],
    "payments.from": ["from", "payment from", "period start", "payment date", "due date", "date", "start date"],
    "payments.to": ["to", "payment to", "period end", "end date"],
    "payments.amount": ["amount", "payment amount", "rent", "payment", "monthly rent", "annual rent", "rent amount", "condition amount"],
    "payments.frequency": ["frequency", "payment frequency"],
    "payments.kind": ["type", "payment type", "kind", "condition type"],
    "payments.index_name": ["index", "index name", "cpi index"],
    "payments.index_base": ["index base", "base index", "base"],
    "options.kind": ["option type", "type", "kind"],
    "options.exercise_from": ["exercise from", "notice from", "from"],
    "options.exercise_to": ["exercise to", "notice by", "to"],
    "options.new_end_date": ["new end date", "extended end date", "end date"],
    "options.price": ["price", "exercise price", "penalty"],
    "options.reasonably_certain": ["reasonably certain", "certain", "likely"],
    "components.name": ["component", "name", "description"],
    "components.kind": ["type", "kind", "lease or non lease"],
    "components.amount": ["amount", "charge"],
    "components.frequency": ["frequency"],
    "documents.file_name": ["file", "file name", "document", "contract file"],
}
for k in KEYS:
    SYNONYMS.setdefault(k, []).extend([k.replace("_", " "), LABEL[k].lower()])
for role, cols in ARRAYS.items():
    for c in cols:
        SYNONYMS.setdefault(f"{role}.{c}", []).append(c.replace("_", " "))

# Presets are saved mappings: data, not code. Each maps a normalized header to a field key.
PRESETS: dict[str, dict[str, Any]] = {
    "komputy_v2": {"label": "Komputy template v2", "description": "Leases, Payments, Options and Components sheets from our template.", "columns": {}},
    "komputy_v1": {
        "label": "Komputy template v1",
        "description": "The one-sheet CSV template (one payment line per lease).",
        "columns": {"payment amount": "payments.amount", "paymentamount": "payments.amount", "payment_amount": "payments.amount"},
    },
    "sap_refx": {
        "label": "SAP RE-FX",
        "description": "Contract and condition export (RECN / condition items).",
        "columns": {"contract": "lease_ref", "contract name": "name", "company code": "entity", "business partner": "lessor", "contract start": "commencement_date",
                    "1st contract end": "end_date", "condition amount": "payments.amount", "valid from": "payments.from", "valid to": "payments.to", "condition type": "payments.kind",
                    "frequency": "payments.frequency", "currency": "currency"},
    },
    "oracle_lease": {
        "label": "Oracle Lease and Asset",
        "description": "Lease details and payment schedule export.",
        "columns": {"lease number": "lease_ref", "lease name": "name", "lessor name": "lessor", "commencement date": "commencement_date", "termination date": "end_date",
                    "payment amount": "payments.amount", "start date": "payments.from", "end date": "payments.to", "payment frequency": "payments.frequency", "ledger": "entity"},
    },
    "visual_lease": {
        "label": "Visual Lease",
        "description": "Lease abstract export.",
        "columns": {"lease id": "lease_ref", "lease name": "name", "landlord": "lessor", "lease commencement": "commencement_date", "lease expiration": "end_date",
                    "base rent": "payments.amount", "rent start": "payments.from", "rent end": "payments.to", "property address": "location"},
    },
    "leasequery": {
        "label": "LeaseQuery",
        "description": "Lease list export.",
        "columns": {"lease name": "name", "lease id": "lease_ref", "vendor": "lessor", "lease start date": "commencement_date", "lease end date": "end_date",
                    "payment": "payments.amount", "payment frequency": "payments.frequency", "discount rate": "discount_rate_pct", "asset type": "asset_class"},
    },
    "costar": {
        "label": "CoStar Real Estate Manager",
        "description": "Lease and rent schedule export.",
        "columns": {"lease id": "lease_ref", "lease name": "name", "landlord": "lessor", "commencement": "commencement_date", "expiration": "end_date",
                    "amount": "payments.amount", "begin": "payments.from", "end": "payments.to", "frequency": "payments.frequency"},
    },
    "payment_ledger": {
        "label": "Payment ledger (one row per payment)",
        "description": "A single sheet with one row per payment: lease reference, date and amount.",
        "columns": {"payment date": "payments.from", "due date": "payments.from", "date": "payments.from", "amount": "payments.amount"},
        "role": "payments",
    },
}


def _n(s: str) -> str:
    return re.sub(r"[^a-z0-9]+", " ", str(s).lower()).strip()


def read_sheets(name: str, raw: bytes) -> list[tuple[str, list[list[str]]]]:
    """Every non-empty sheet (csv = one sheet). Values as strings, dates ISO."""
    if not name.lower().endswith((".xlsx", ".xlsm")):
        return [(name.rsplit(".", 1)[0], parse_file(name, raw))]
    from datetime import date, datetime

    from openpyxl import load_workbook

    wb = load_workbook(io.BytesIO(raw), read_only=True, data_only=True)
    out = []
    for ws in wb.worksheets:
        rows = []
        for r in ws.iter_rows(values_only=True):
            vals = ["" if v is None else v.date().isoformat() if isinstance(v, datetime) else v.isoformat() if isinstance(v, date) else str(v) for v in r]
            if any(x.strip() for x in vals):
                rows.append(vals)
        if rows:
            out.append((ws.title, rows))
    return out


def guess_role(sheet: str, headers: list[str]) -> str:
    s = _n(sheet)
    for role in ROLES:
        if role.rstrip("s") in s:
            return role
    if s in ("help", "lists", "instructions", "readme"):
        return "ignore"
    return "leases"


def _sniff(values: list[str]) -> str | None:
    vs = [v for v in values if v.strip()][:20]
    if not vs:
        return None
    if all(to_date(v) and not re.fullmatch(r"\d+(\.\d+)?", v) for v in vs):
        return "date"
    if all(re.fullmatch(r"\d+(\.\d+)?\s*%", v) for v in vs):
        return "pct"
    if all(to_money(v) is not None for v in vs):
        return "money"
    return None


def match_columns(role: str, headers: list[str], rows: list[list[str]], preset: dict | None = None) -> dict[str, str | None]:
    """header -> field key (or None). Preset first, then exact synonym, then fuzzy, then value sniffing for what is left."""
    prefix = "" if role == "leases" else f"{role}."
    allowed = [k for k in SYNONYMS if (k.startswith(prefix) if prefix else ("." not in k or k.startswith("payments.")))]
    if role == "payments":  # ledger: lease columns can sit on the payments sheet too
        allowed += KEYS
    elif prefix:
        allowed.append("lease_ref")
    taken: set[str] = set()
    out: dict[str, str | None] = {}
    pcols = {_n(k): v for k, v in ((preset or {}).get("columns") or {}).items()}
    for h in headers:
        k = pcols.get(_n(h))
        if k and k not in taken:
            out[h] = k
            taken.add(k)
    for h in headers:
        if h in out:
            continue
        nh = _n(h)
        hit = next((k for k in allowed if k not in taken and (nh == _n(k) or nh in (_n(s) for s in SYNONYMS[k]))), None)
        if hit is None:
            cands = {_n(s): k for k in allowed if k not in taken for s in [k, *SYNONYMS[k]]}
            m = difflib.get_close_matches(nh, list(cands), n=1, cutoff=0.85)
            hit = cands[m[0]] if m else None
        out[h] = hit
        if hit:
            taken.add(hit)
    by_kind = {"date": [f"{prefix}from", "commencement_date", "end_date"] if prefix else ["commencement_date", "end_date"], "pct": ["discount_rate_pct"], "money": [f"{prefix}amount" if prefix else "payments.amount"]}
    for j, h in enumerate(headers):
        if out[h] is None and (kind := _sniff([r[j] if j < len(r) else "" for r in rows])):
            k = next((k for k in by_kind[kind] if k in SYNONYMS and k not in taken), None)
            if k:
                out[h] = k
                taken.add(k)
    return out


def auto_mapping(sheets: list[tuple[str, list[list[str]]]], preset: dict | None = None) -> list[dict]:
    out = []
    only = len(sheets) == 1
    for name, rows in sheets:
        headers = [h.strip() for h in rows[0]]
        role = (preset or {}).get("role") if only and (preset or {}).get("role") else guess_role(name, headers)
        cols = {} if role == "ignore" else match_columns(role, headers, rows[1:], preset)
        out.append({"sheet": name, "role": role, "columns": cols})
    return out


def build_items(sheets: list[tuple[str, list[list[str]]]], mapping: list[dict]) -> list[dict]:
    """Joins every sheet into one item per lease: {ref, name, fields, arrays, attributes, file_name}."""
    items: dict[str, dict] = {}
    order: list[str] = []
    data = {name: rows for name, rows in sheets}

    def item(ref: str) -> dict:
        if ref.lower() not in items:
            items[ref.lower()] = {"ref": ref, "fields": {"lease_ref": fv(ref, "sheet")}, "arrays": empty_arrays(), "attributes": {}, "file_name": None}
            order.append(ref.lower())
        return items[ref.lower()]

    m_sorted = sorted(mapping, key=lambda m: m["role"] != "leases")  # leases first so their refs exist
    for m in m_sorted:
        role, rows = m["role"], data.get(m["sheet"]) or []
        if role == "ignore" or len(rows) < 2:
            continue
        headers = [h.strip() for h in rows[0]]
        cols = m.get("columns") or {}
        ref_h = next((h for h, k in cols.items() if k == "lease_ref"), None)
        for i, r in enumerate(rows[1:]):
            vals = {h: (r[j].strip() if j < len(r) else "") for j, h in enumerate(headers)}
            ref = vals.get(ref_h or "", "") or (vals.get(next((h for h, k in cols.items() if k == "name"), ""), "") if role == "leases" else "")
            if not ref:
                ref = f"ROW-{i + 2}" if role == "leases" else ""
            if not ref:
                continue
            it = item(ref)
            line: dict[str, dict] = {}
            for h, v in vals.items():
                k = cols.get(h)
                if role == "documents":
                    if k == "documents.file_name" and v:
                        it["file_name"] = v
                    continue
                if not k:
                    if v and role == "leases":
                        it["attributes"][h] = v
                    continue
                if "." in k:
                    arr, sub = k.split(".", 1)
                    if arr == role or (role == "leases" and arr == "payments"):
                        line[sub] = fv(v, "sheet")
                elif k not in it["fields"] or not it["fields"][k]["value"]:
                    it["fields"][k] = fv(v, "sheet")
            if line and role == "payments" and "payments.to" not in cols.values() and "from" in line:
                line["to"] = dict(line["from"])  # ledger: one dated payment per row
            if line and role in ("payments", "options", "components"):
                it["arrays"][role].append(line)
            elif line and role == "leases":  # one inline line over the whole term (v1 template, simple exports)
                line.setdefault("from", it["fields"].get("commencement_date") or fv(None, "sheet"))
                line.setdefault("to", it["fields"].get("end_date") or fv(None, "sheet"))
                line.setdefault("frequency", it["fields"].get("frequency") or fv(None, "sheet"))
                line.setdefault("kind", fv("fixed", "sheet"))
                it["arrays"]["payments"].append(line)
    for it in items.values():
        for p in it["arrays"]["payments"]:
            p.setdefault("kind", fv("fixed", "sheet"))
            if not (p.get("frequency") or {}).get("value"):
                p["frequency"] = dict(it["fields"].get("frequency") or fv(None, "sheet"))
        if not (it["fields"].get("frequency") or {}).get("value") and it["arrays"]["payments"]:  # ledgers carry it per line
            it["fields"]["frequency"] = dict(it["arrays"]["payments"][0]["frequency"])
        it["name"] = (it["fields"].get("name") or {}).get("value") or it["ref"]
    return [items[k] for k in order]


# ─── AI mapping assist ─────────────────────────────────────────────────────

REQUIRED = [k for k, _l, _g, req, *_ in FIELDS if req]
ALL_KEYS = [*KEYS, *(f"{r}.{c}" for r, cs in ARRAYS.items() for c in cs)]


def needs_assist(mapping: list[dict]) -> bool:
    """Fewer than 70% of the required fields found a column on the main leases sheet."""
    main = next((m for m in mapping if m["role"] == "leases"), None)
    got = set((main or {}).get("columns", {}).values())
    return main is not None and sum(k in got for k in REQUIRED) < 0.7 * len(REQUIRED)


def _fits(role: str, key: str) -> bool:
    return "." not in key or key.split(".")[0] == ("payments" if role == "leases" else role)


async def ai_mapping(sheets: list[tuple[str, list[list[str]]]], mapping: list[dict], client: Any = None) -> dict:
    """Asks the cheap model to map headers auto-mapping left empty. Sends only headers + 5 sample rows per sheet.
    Fills unmapped columns only, with known keys not already used on that sheet. Returns {filled, tokens, cost}."""
    from komputy_workers.leases.intake.extract import CF_MODELS, PRICES, cf_call

    data = dict(sheets)
    sample = [{"sheet": m["sheet"], "role": m["role"], "headers": list(m["columns"]), "rows": data.get(m["sheet"], [[]])[1:6]} for m in mapping if m["role"] != "ignore"]
    obj = lambda p: {"type": "object", "additionalProperties": False, "properties": p, "required": list(p)}  # noqa: E731
    tool = {
        "name": "map_columns",
        "description": "Map spreadsheet headers to lease field keys.",
        "parameters": obj({"columns": {"type": "array", "items": obj({
            "sheet": {"type": "string"}, "header": {"type": "string"}, "key": {"type": ["string", "null"], "enum": [*ALL_KEYS, None]},
        })}}),
    }
    system = (
        "You map spreadsheet column headers of a lease register to field keys. Call map_columns once with one entry per header. "
        "key is null when you are not sure. Keys with a dot (payments.amount) are columns of payment, option or component lines. "
        f"Field keys: {', '.join(f'{k} ({LABEL.get(k, k)})' for k in ALL_KEYS)}."
    )
    args, tin, tout = await cf_call("llama", system, [{"type": "text", "text": json.dumps(sample, default=str)}], tool, client)
    by = {m["sheet"]: m for m in mapping}
    filled = 0
    for c in args.get("columns") or []:
        m, h, k = by.get(c.get("sheet")), c.get("header"), c.get("key")
        if m and m["role"] != "ignore" and k in ALL_KEYS and _fits(m["role"], k) and h in m["columns"] and m["columns"][h] is None and k not in m["columns"].values():
            m["columns"][h] = k
            filled += 1
    pin, pout = PRICES[CF_MODELS["llama"]]
    return {"filled": filled, "tokens": tin + tout, "cost": round((tin * pin + tout * pout) / 1e6, 6)}


# ─── Template v2 ───────────────────────────────────────────────────────────

_EXAMPLES = {
    "Leases": [
        ["HQ-01", "Head office Kigali", "", "FIN", "property", "Vision City Estates", "Kigali", "RWF", "2027-01-01", "2031-12-31", "monthly", "advance", "2", "", "", "", "1200000", "0", "8000000", "9000000", "none", "", "false", ""],
        ["FLEET-07", "Toyota Hilux x4", "", "OPS", "vehicles", "Rwanda Motor Leasing", "Kigali", "RWF", "2027-02-01", "2030-01-31", "monthly", "arrears", "0", "", "", "14.5", "0", "0", "0", "0", "none", "5000000", "true", ""],
    ],
    "Payments": [
        ["HQ-01", "2027-01-01", "2028-12-31", "4500000", "monthly", "fixed", "", ""],
        ["HQ-01", "2029-01-01", "2031-12-31", "4725000", "monthly", "index_linked", "Rwanda CPI", "2028-12"],
        ["FLEET-07", "2027-02-01", "2030-01-31", "1850000", "monthly", "fixed", "", ""],
    ],
    "Options": [["HQ-01", "extension", "2031-01-01", "2031-06-30", "2036-12-31", "", "false"]],
    "Components": [["HQ-01", "Service charge", "non_lease", "350000", "monthly"]],
    "Documents": [["HQ-01", "HQ-01 lease agreement.pdf"]],
}


def template_v2() -> bytes:
    import xlsxwriter

    buf = io.BytesIO()
    wb = xlsxwriter.Workbook(buf, {"in_memory": True})
    head = wb.add_format({"bold": True, "bg_color": "#E8EEF7", "border": 1})
    lists = wb.add_worksheet("Lists")
    named: dict[str, str] = {}
    col = 0
    for key, opts in [*OPTIONS.items(), *((f"{r}.{c}", o) for r, cs in ARRAYS.items() for c, (_k, o) in cs.items() if o)]:
        lists.write(0, col, key)
        lists.write_column(1, col, opts)
        letter = xlsxwriter.utility.xl_col_to_name(col)
        named[key] = f"=Lists!${letter}$2:${letter}${len(opts) + 1}"
        col += 1
    sheets: dict[str, list[tuple[str, str]]] = {
        "Leases": [(k, f"{LABEL[k]}{' (required)' if req else ''}") for k, _l, _g, req, _kd, _o in FIELDS],
        "Payments": [("lease_ref", "Lease reference from the Leases sheet"), *((f"payments.{c}", c) for c in ARRAYS["payments"])],
        "Options": [("lease_ref", "Lease reference"), *((f"options.{c}", c) for c in ARRAYS["options"])],
        "Components": [("lease_ref", "Lease reference"), *((f"components.{c}", c) for c in ARRAYS["components"])],
        "Documents": [("lease_ref", "Lease reference"), ("documents.file_name", "Contract file name uploaded in the same session")],
    }
    for title, cols in sheets.items():
        ws = wb.add_worksheet(title)
        for j, (key, help_) in enumerate(cols):
            ws.write(0, j, key.split(".")[-1], head)
            ws.write_comment(0, j, help_)
            ws.set_column(j, j, 18)
            if key in named:
                ws.data_validation(1, j, 10000, j, {"validate": "list", "source": named[key]})
        for i, r in enumerate(_EXAMPLES[title]):
            ws.write_row(i + 1, 0, r)
        ws.freeze_panes(1, 0)
    help_ws = wb.add_worksheet("Help")
    for i, line in enumerate([
        "Komputy lease import template v2.",
        "Leases: one row per lease. Payments, Options and Components: many rows per lease, joined on lease_ref.",
        "Dates are YYYY-MM-DD. Amounts are plain numbers. Rates are percentages (4.5 means 4.5%).",
        "Payments cover step rents, rent free periods (leave a gap or set rent_free_months) and CPI (kind index_linked).",
        "Options follow IFRS 16 B34-B41: reasonably_certain true only if exercise is reasonably certain.",
        "Columns you add are kept on the lease as extra attributes.",
    ]):
        help_ws.write(i, 0, line)
    lists.hide()
    wb.close()
    return buf.getvalue()
