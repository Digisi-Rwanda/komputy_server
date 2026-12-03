"""Contract extraction with Claude: the document goes in as a content block (scans included), a strict tool returns every
field with page, quote and confidence. Nothing is guessed: a field not in the contract comes back null."""

import base64
import os
from typing import Any

from komputy_workers.leases.intake import ARRAYS, FIELDS, empty_arrays, fv
from komputy_workers.leases.intake.documents import DOCX, PDF, media_type

MODELS = {"opus": "claude-opus-5-5", "sonnet": "claude-sonnet-5-5"}
TOOL = "record_leases"
# $ per 1M tokens (input, output), for usage metering on the intake item
PRICES = {"claude-opus-5-5": (4.0, 20.0), "claude-sonnet-5-5": (2.0, 10.0)}


class ExtractError(Exception):
    """Item-level failure shown on the review row."""


def _ev(kind: str = "string") -> dict:
    return {
        "type": "object",
        "additionalProperties": False,
        "properties": {
            "value": {"type": [kind, "null"]},
            "page": {"type": ["integer", "null"]},
            "quote": {"type": ["string", "null"]},
            "confidence": {"type": "string", "enum": ["high", "medium", "low"]},
        },
        "required": ["value", "page", "quote", "confidence"],
    }


def _obj(props: dict) -> dict:
    return {"type": "object", "additionalProperties": False, "properties": props, "required": list(props)}


def tool_schema() -> dict:
    lease = _obj({
        **{k: _ev() for k, *_ in FIELDS},
        **{name: {"type": "array", "items": _obj({c: _ev() for c in cols})} for name, cols in ARRAYS.items()},
    })
    return {
        "name": TOOL,
        "description": "Record every lease found in the document. Call it exactly once with all leases.",
        "strict": True,
        "input_schema": _obj({"leases": {"type": "array", "items": lease}}),
    }


SYSTEM = f"""You extract IFRS 16 lease terms from contracts for an accounting system. Accuracy matters more than coverage.

Call the {TOOL} tool once. Return one entry in `leases` per lease in the document (a master agreement or schedule can hold several).
For every field return:
- value: the normalized value, or null when the contract does not state it. Never guess or infer a value that is not written.
- page: the 1-based page where the evidence is, or null.
- quote: the exact text from the contract that supports the value, copied character for character (short, one clause), or null.
- confidence: high when the text states it plainly, medium when you had to interpret, low when unsure.

Formats: dates YYYY-MM-DD; amounts as plain decimal numbers without separators or currency; percentages in percent units (4.5);
currency as an ISO 4217 code; frequency one of monthly, quarterly, semiannual, annual; timing advance or arrears;
asset_class one of property, vehicles, equipment, it, land; exemption none, short_term or low_value; booleans "true" or "false".
payments: one line per rent step (from, to, amount per payment, frequency, kind fixed, in_substance_fixed, variable or index_linked,
index_name and index_base for CPI). Rent free periods are gaps between lines, plus rent_free_months.
options: extension, termination and purchase options (IFRS 16 B34-B41); reasonably_certain only "true" when the contract makes exercise
economically compelling, otherwise "false" with low confidence. components: lease and non-lease charges (service charge, maintenance).
lease_ref is the contract or schedule number. discount_rate_pct only when the contract states an implicit or interest rate."""


def content_block(name: str, raw: bytes, text_pages: list[str]) -> dict:
    mt = media_type(name)
    if mt == PDF:
        return {"type": "document", "source": {"type": "base64", "media_type": PDF, "data": base64.b64encode(raw).decode()}}
    if mt == DOCX:
        return {"type": "document", "source": {"type": "text", "media_type": "text/plain", "data": "\n".join(text_pages)}}
    if mt:
        return {"type": "image", "source": {"type": "base64", "media_type": mt, "data": base64.b64encode(raw).decode()}}
    raise ExtractError("Upload a PDF, Word (.docx) or image file.")


def to_item(lease: dict) -> tuple[dict, dict]:
    """Tool output -> (fields, arrays) of FieldValues with source "ai"."""

    def conv(e: Any) -> dict:
        e = e if isinstance(e, dict) else {}
        return fv(e.get("value"), "ai", e.get("page"), e.get("quote"), e.get("confidence") or "low")

    fields = {k: conv(lease.get(k)) for k, *_ in FIELDS}
    arrays = empty_arrays()
    for name, cols in ARRAYS.items():
        for row in lease.get(name) or []:
            arrays[name].append({c: conv(row.get(c)) for c in cols})
    return fields, arrays


async def extract(name: str, raw: bytes, text_pages: list[str], model: str = "opus", client: Any = None) -> dict:
    """{leases: [(fields, arrays)], model, tokens, cost}. Raises ExtractError with a message for the review row."""
    if client is None:
        if not os.environ.get("ANTHROPIC_API_KEY"):
            raise ExtractError("Contract reading isn't configured on the server (ANTHROPIC_API_KEY is missing). Ask your administrator.")
        import anthropic

        client = anthropic.AsyncAnthropic(timeout=600, max_retries=3)
    mid = MODELS.get(model, MODELS["opus"])
    import anthropic

    try:
        async with client.beta.messages.stream(
            model=mid,
            max_tokens=64000,
            betas=["server-side-fallback-2026-07-01"],
            system=[{"type": "text", "text": SYSTEM, "cache_control": {"type": "ephemeral"}}],  # caches tools + system
            tools=[tool_schema()],
            tool_choice={"type": "auto"},
            thinking={"type": "adaptive"},
            output_config={"effort": "high"},
            messages=[{"role": "user", "content": [content_block(name, raw, text_pages), {"type": "text", "text": f"File: {name}. Extract the leases and call {TOOL}."}]}],
            extra_body={"fallbacks": "default"},
        ) as stream:
            msg = await stream.get_final_message()
    except anthropic.APIStatusError as e:
        raise ExtractError(f"Claude couldn't read this file ({e.status_code}). Try again later.") from e
    except anthropic.APIConnectionError as e:
        raise ExtractError("Couldn't reach Claude. Try again later.") from e
    if msg.stop_reason == "refusal":
        raise ExtractError("Claude declined to read this file. Enter the lease manually.")
    if msg.stop_reason == "max_tokens":
        raise ExtractError("The file holds more leases than one pass can read. Split it and upload again.")
    call = next((b for b in msg.content if getattr(b, "type", "") == "tool_use" and b.name == TOOL), None)
    leases = (call.input or {}).get("leases") if call else None
    if not isinstance(leases, list):
        raise ExtractError("No lease terms were found in this file.")
    u = msg.usage
    used = getattr(msg, "model", None) or mid
    tin = (u.input_tokens or 0) + (getattr(u, "cache_read_input_tokens", 0) or 0) + (getattr(u, "cache_creation_input_tokens", 0) or 0)
    pin, pout = PRICES.get(used, PRICES[mid])
    return {
        "leases": [to_item(x) for x in leases],
        "model": used,
        "tokens": tin + (u.output_tokens or 0),
        "cost": round((tin * pin + (u.output_tokens or 0) * pout) / 1e6, 6),
    }
