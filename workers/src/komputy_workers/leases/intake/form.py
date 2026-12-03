"""Komputy Lease Summary form: a fillable PDF whose fields are read exactly (source "form", confidence high), no AI."""

import io

from komputy_workers.leases.intake import ARRAYS, FIELDS, empty_arrays, fv

MARKER, VERSION = "komputy_form", "lease_summary_v1"
ROWS = {"payments": 8, "options": 3, "components": 3}


def read_form(raw: bytes) -> tuple[dict, dict] | None:
    """(fields, arrays) when the PDF is our form, else None."""
    from pypdf import PdfReader

    try:
        got = PdfReader(io.BytesIO(raw)).get_fields() or {}
    except Exception:
        return None
    vals = {k: (f.get("/V") if isinstance(f, dict) else None) for k, f in got.items()}
    if str(vals.get(MARKER) or "") != VERSION:
        return None
    s = lambda k: str(vals.get(k) or "").strip()  # noqa: E731
    fields = {k: fv(s(k), "form", confidence="high") for k, *_ in FIELDS if s(k)}
    arrays = empty_arrays()
    for name, n in ROWS.items():
        for i in range(1, n + 1):
            row = {c: fv(s(f"{name}.{i}.{c}"), "form", confidence="high") for c in ARRAYS[name] if s(f"{name}.{i}.{c}")}
            if row:
                arrays[name].append(row)
    return fields, arrays


def summary_form() -> bytes:
    """Generates the fillable form (reportlab, a dev dependency: the PDF is generated once and shipped with the API)."""
    from reportlab.lib.pagesizes import A4
    from reportlab.pdfgen import canvas

    buf = io.BytesIO()
    c = canvas.Canvas(buf, pagesize=A4)
    c.setTitle("Komputy Lease Summary")
    _w, h = A4
    form = c.acroForm
    form.textfield(name=MARKER, value=VERSION, x=0, y=0, width=1, height=1, borderWidth=0, fieldFlags="readOnly")
    y = h - 50
    c.setFont("Helvetica-Bold", 14)
    c.drawString(40, y, "Komputy Lease Summary (key terms)")
    c.setFont("Helvetica", 8)
    c.drawString(40, y - 14, "Dates YYYY-MM-DD. Amounts as plain numbers. Rates in percent. Upload this PDF with the contract: fields are read exactly.")
    y -= 40

    def field(name: str, label: str, x: float, width: float) -> None:
        c.setFont("Helvetica", 7)
        c.drawString(x, y + 16, label)
        form.textfield(name=name, x=x, y=y, width=width, height=14, borderWidth=0.5, fontSize=8, forceBorder=True)

    for i, (k, label, *_r) in enumerate(FIELDS):
        col = i % 2
        field(k, label, 40 + col * 265, 250)
        if col == 1:
            y -= 30
    y -= 40
    for name, n in ROWS.items():
        if y < 120:
            c.showPage()
            y = h - 60
        c.setFont("Helvetica-Bold", 10)
        c.drawString(40, y + 30, name.capitalize())
        cols = list(ARRAYS[name])
        cw = 515 / len(cols)
        for i in range(1, n + 1):
            for j, col_name in enumerate(cols):
                field(f"{name}.{i}.{col_name}", col_name if i == 1 else "", 40 + j * cw, cw - 4)
            y -= 22 if i > 1 else 26
        y -= 40
    c.save()
    return buf.getvalue()
