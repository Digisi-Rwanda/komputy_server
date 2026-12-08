"""Contract text per page: PDF via pdfplumber (pypdf fallback), Word via python-docx. Scans have no text: Claude reads them."""

import io
import logging

log = logging.getLogger(__name__)
PDF, DOCX = "application/pdf", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
# converted to text by Cloudflare toMarkdown (extract.to_markdown)
CONVERT = {".doc": "application/msword", ".odt": "application/vnd.oasis.opendocument.text", ".rtf": "application/rtf", ".xls": "application/vnd.ms-excel"}
IMAGES = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp"}


def media_type(name: str) -> str | None:
    n = name.lower()
    if n.endswith(".pdf"):
        return PDF
    if n.endswith(".docx"):
        return DOCX
    return next((t for ext, t in {**IMAGES, **CONVERT}.items() if n.endswith(ext)), None)


def pages(name: str, raw: bytes) -> list[str]:
    """Text of each page (one entry for Word; empty for images, scans and CONVERT formats)."""
    mt = media_type(name)
    if mt == DOCX:
        import docx

        d = docx.Document(io.BytesIO(raw))
        parts = [p.text for p in d.paragraphs]
        parts += [" | ".join(c.text for c in row.cells) for t in d.tables for row in t.rows]
        return ["\n".join(parts)]
    if mt == PDF:
        try:
            import pdfplumber

            with pdfplumber.open(io.BytesIO(raw)) as pdf:
                return [p.extract_text() or "" for p in pdf.pages]
        except Exception:  # damaged PDFs pdfminer rejects: pypdf is more forgiving
            log.warning("pdfplumber failed, falling back to pypdf", exc_info=True)
            from pypdf import PdfReader

            return [p.extract_text() or "" for p in PdfReader(io.BytesIO(raw)).pages]
    return []


def words(raw: bytes) -> list[list[dict]]:
    """Word boxes per PDF page ({text, x0, top, x1, bottom}) for highlighting a quote on the page."""
    import pdfplumber

    with pdfplumber.open(io.BytesIO(raw)) as pdf:
        return [[{k: w[k] for k in ("text", "x0", "top", "x1", "bottom")} for w in p.extract_words()] for p in pdf.pages]
