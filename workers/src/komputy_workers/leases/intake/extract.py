"""Contract extraction: Claude (document block, scans included) or Workers AI on Cloudflare (text, or page images for scans).
One strict tool returns every field with page, quote and confidence. Nothing is guessed: a field not in the contract comes back null."""

import asyncio
import base64
import contextlib
import io
import json
import os
from collections.abc import AsyncIterator
from typing import Any

import httpx

from komputy_workers.leases.intake import AMEND_FIELDS, ARRAYS, FIELDS, empty_arrays, fv
from komputy_workers.leases.intake.documents import CONVERT, DOCX, IMAGES, PDF, media_type

MODELS = {"opus": "claude-opus-5-5", "sonnet": "claude-sonnet-5-5"}
CF_MODELS = {"qwen": "@cf/qwen/qwen3.8-27b", "llama": "@cf/meta/llama-4-scout-17b-16e-instruct"}
CF_CTX = {"qwen": 262_000, "llama": 131_000}  # context window, tokens
CF_MAX_TOKENS = 16_000
RETRY_DELAY = 2.0  # seconds before the one retry on timeouts, 429 and 5xx
TOOL = "record_leases"
DERIVED = "Calculated from the contract, check it."
DISAGREE = "Two readings disagree"
# $ per 1M tokens (input, output), for usage metering on the intake item
PRICES = {
    "claude-opus-5-5": (4.0, 20.0), "claude-sonnet-5-5": (2.0, 10.0),
    CF_MODELS["qwen"]: (0.45, 3.20), CF_MODELS["llama"]: (0.27, 0.85),
}
REQUIRED = [k for k, _l, _g, req, *_ in FIELDS if req]
AMEND_REQUIRED = ["effective_date", "change_kind"]


UPLOAD = "Upload a PDF, Word (.docx, .doc), OpenDocument (.odt), RTF, Excel (.xls) or image file."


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
            "derived": {"type": "boolean"},
        },
        "required": ["value", "page", "quote", "confidence", "derived"],
    }


def _obj(props: dict) -> dict:
    return {"type": "object", "additionalProperties": False, "properties": props, "required": list(props)}


def tool_schema() -> dict:
    lease = _obj({
        **{k: _ev() for k, *_ in (*FIELDS, *AMEND_FIELDS)},
        **{name: {"type": "array", "items": _obj({c: _ev() for c in cols})} for name, cols in ARRAYS.items()},
    })
    return {
        "name": TOOL,
        "description": "Record every lease, or every change to an existing lease, found in the document. Call it exactly once with all of them.",
        "strict": True,
        "input_schema": _obj({"leases": {"type": "array", "items": lease}}),
    }


SYSTEM = f"""You extract IFRS 16 lease terms from contracts for an accounting system. Accuracy matters more than coverage.

Call the {TOOL} tool once. Return one entry in `leases` per lease in the document (a master agreement or schedule can hold several).
Copy only what is written. Never compute, convert, assume or fill in a value from general knowledge or typical leases.
For every field return:
- value: the normalized value, or null when the contract does not state it.
- page: the 1-based page of the quote, or null.
- quote: the supporting text copied verbatim from the document, character for character (short, one clause), or null.
  Never paraphrase or fix typos in a quote.
- confidence: high only when the value appears verbatim in the quote, medium when you had to interpret wording, low when unsure.
- derived: true when the value is not written as such but worked out from what is written (an end date from "a term of
  five years", an amount from a yearly figure). Then quote the text you worked from and set confidence low. Otherwise false.

Formats: dates YYYY-MM-DD; amounts as plain decimal numbers without separators or currency; percentages in percent units (4.5);
currency as an ISO 4217 code; frequency one of monthly, quarterly, semiannual, annual; timing advance or arrears;
asset_class one of property, vehicles, equipment, it, land; exemption none, short_term or low_value; booleans "true" or "false".
payments: one line per rent step (from, to, amount per payment, frequency, kind fixed, in_substance_fixed, variable or index_linked,
index_name and index_base for CPI). Rent free periods are gaps between lines, plus rent_free_months.
A fixed percentage rent increase ("rent increases by 5% every year", "3% annual escalation") goes in escalation_pct (5) and
escalation_every_months (12), with ONE payment line at the starting rent for the whole term: never work out the increased amounts.
Only list several payment lines when the contract itself states each amount (a rent table or schedule of stepped rents).
options: extension, termination and purchase options (IFRS 16 B34-B41); reasonably_certain only "true" when the contract makes exercise
economically compelling, otherwise "false" with low confidence. components: separately priced charges, kind lease or non_lease only (service charge, maintenance are non_lease);
usage-based or variable charges are not components: put them in payments with kind variable.
lease_ref is the contract or schedule number. discount_rate_pct only when the contract states an implicit or interest rate.

New lease or a change (document_kind): "amendment" when the document changes a lease that already exists (an addendum, amendment,
variation, side letter, renewal or extension agreement, rent review or CPI/indexation notice, surrender or early termination
agreement); otherwise "new_lease". For an amendment fill:
- amends_ref: the number or reference of the original contract it changes, as written; lessor, location and name as written,
  to find that lease. Leave the other new-lease fields null unless the document restates them.
- change_kind: termination when the whole lease ends early; index when only the rent changes under an index or CPI clause;
  term when only the end date changes (extension, shortening, an option exercised); modification for anything else (new rent,
  space added or given up, or several changes together).
- effective_date: the date the change takes effect (for a termination, the date the lease ends).
- new_rent: the rent per payment from effective_date, at the lease's payment frequency, as written.
- new_end_date: the new end date, when the term changes.
- space_reduction_pct: the share of the space given up, in percent, only when the document states it or the areas before and after.
- termination_penalty: a payment for ending early. change_summary: one plain sentence saying what changes.
Leave the amendment fields null for a new lease."""


def content_block(name: str, raw: bytes, text_pages: list[str]) -> dict:
    mt = media_type(name)
    if mt == PDF:
        return {"type": "document", "source": {"type": "base64", "media_type": PDF, "data": base64.b64encode(raw).decode()}}
    if mt == DOCX or mt in CONVERT.values():
        return {"type": "document", "source": {"type": "text", "media_type": "text/plain", "data": "\n".join(text_pages)}}
    if mt:
        return {"type": "image", "source": {"type": "base64", "media_type": mt, "data": base64.b64encode(raw).decode()}}
    raise ExtractError(UPLOAD)


def to_item(lease: dict) -> tuple[dict, dict]:
    """Tool output -> (fields, arrays) of FieldValues with source "ai"."""

    def conv(e: Any) -> dict:
        e = e if isinstance(e, dict) else {}
        derived = e.get("derived") is True and e.get("value") is not None
        out = fv(e.get("value"), "ai", e.get("page"), e.get("quote"), "low" if derived else e.get("confidence") or "low")
        if derived:
            out["note"] = DERIVED  # checks.check turns a note into a warning, also after a re-check
        return out

    fields = {k: conv(lease.get(k)) for k, *_ in (*FIELDS, *AMEND_FIELDS)}
    arrays = empty_arrays()
    for name, cols in ARRAYS.items():
        for row in lease.get(name) or []:
            arrays[name].append({c: conv(row.get(c)) for c in cols})
    return fields, arrays


async def extract(
    name: str, raw: bytes, text_pages: list[str], model: str = "opus", fallback: bool = False, client: Any = None, claude_client: Any = None
) -> dict:
    """{leases: [(fields, arrays)], model, tokens, cost}. Raises ExtractError with a message for the review row.
    model: opus/sonnet (Claude) or qwen/llama (Cloudflare); anything else reads as qwen. `client` serves the chosen provider."""
    if model in MODELS:
        return await _claude(name, raw, text_pages, model, client)
    model = model if model in CF_MODELS else "qwen"
    try:
        res, err = await _cloudflare(name, raw, text_pages, model, client), None
    except ExtractError as e:
        res, err = None, e
    if not (fallback and os.environ.get("ANTHROPIC_API_KEY") and (res is None or _missing(res) > 3)):
        if err:
            raise err
        return res
    second = await _claude(name, raw, text_pages, "sonnet", claude_client)
    if res:
        _mark_disagreements(res["leases"], second["leases"])
    return {
        "leases": second["leases"],
        "model": f"{model}+sonnet",
        "tokens": second["tokens"] + (res["tokens"] if res else 0),
        "cost": round(second["cost"] + (res["cost"] if res else 0), 6),
    }


def _missing(res: dict) -> int:
    """Most required fields left empty by any lease or change (all of them when nothing was found)."""

    def need(f: dict) -> list[str]:
        return AMEND_REQUIRED if (f.get("document_kind") or {}).get("value") == "amendment" else REQUIRED

    return max((sum(not (f.get(k) or {}).get("value") for k in need(f)) for f, _a in res["leases"]), default=len(REQUIRED))


def _same(a: str, b: str) -> bool:
    from komputy_workers.leases.intake.checks import norm_text, to_date, to_money

    for conv in (to_date, to_money):
        x, y = conv(a), conv(b)
        if x is not None and y is not None:
            return x == y
    return norm_text(a) == norm_text(b)


def _mark_disagreements(first: list[tuple[dict, dict]], second: list[tuple[dict, dict]]) -> None:
    """Lowers confidence on fields the two readings both found but read differently (same lease order assumed)."""
    # shortcut: compares top-level fields only, not payment/option rows; extend if reviewers miss row-level disagreements
    for (f1, _a1), (f2, _a2) in zip(first, second, strict=False):
        for k, b in f2.items():
            a = (f1.get(k) or {}).get("value")
            if a and b.get("value") and not _same(a, b["value"]):
                b["confidence"] = "low"
                b["note"] = DISAGREE


async def _claude(name: str, raw: bytes, text_pages: list[str], model: str, client: Any) -> dict:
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


# --- Cloudflare Workers AI (OpenAI-compatible) ----------------------------------------------------------------------


def cf_config() -> tuple[str, dict]:
    """(base url, headers). Raises ExtractError naming the missing env var."""
    for k in ("CF_ACCOUNT_ID", "CF_AI_TOKEN"):
        if not os.environ.get(k):
            raise ExtractError(f"Contract reading isn't configured on the server ({k} is missing). Ask your administrator.")
    headers = {"Authorization": f"Bearer {os.environ['CF_AI_TOKEN']}"}
    if gw := os.environ.get("CF_AI_GATEWAY"):
        headers["cf-aig-gateway-id"] = gw
    return f"https://api.cloudflare.com/client/v4/accounts/{os.environ['CF_ACCOUNT_ID']}/ai", headers


@contextlib.asynccontextmanager
async def _http(client: httpx.AsyncClient | None) -> AsyncIterator[httpx.AsyncClient]:
    if client is not None:
        yield client
        return
    async with httpx.AsyncClient(timeout=300) as c:
        yield c


async def _post(client: httpx.AsyncClient, url: str, headers: dict, **kw: Any) -> dict:
    """One retry with backoff on timeouts, 429 and 5xx; other 4xx fail at once."""
    for attempt in (0, 1):
        try:
            r = await client.post(url, headers=headers, **kw)
            if r.status_code < 400:
                return r.json()
            if r.status_code != 429 and r.status_code < 500:
                raise ExtractError(f"The AI service couldn't read this file ({r.status_code}). Try again later or enter the lease manually.")
        except httpx.TransportError:
            pass
        if attempt == 0:
            await asyncio.sleep(RETRY_DELAY)
    raise ExtractError("Couldn't reach the AI service. Try again later.")


async def cf_call(model: str, system: str, content: list[dict], tool: dict, client: httpx.AsyncClient | None = None) -> tuple[dict, int, int]:
    """Forces one function call; returns (arguments, input tokens, output tokens). Retries once on a missing or invalid call."""
    base, headers = cf_config()
    body = {
        "model": CF_MODELS[model],
        "messages": [{"role": "system", "content": system}, {"role": "user", "content": content}],
        "temperature": 0,
        "max_tokens": CF_MAX_TOKENS,
        "tools": [{"type": "function", "function": tool}],
        "tool_choice": {"type": "function", "function": {"name": tool["name"]}},
    }
    if model == "qwen":
        body["reasoning_effort"] = "low"  # default xhigh is slow; low read our test contract as accurately
    tin = tout = 0
    async with _http(client) as c:
        for _ in (0, 1):
            data = await _post(c, f"{base}/v1/chat/completions", headers, json=body)
            data = data if "choices" in data else data.get("result") or {}
            u = data.get("usage") or {}
            tin, tout = tin + (u.get("prompt_tokens") or 0), tout + (u.get("completion_tokens") or 0)
            try:
                args = data["choices"][0]["message"]["tool_calls"][0]["function"]["arguments"]
                args = json.loads(args) if isinstance(args, str) else args
            except (KeyError, IndexError, TypeError, ValueError):
                continue
            if isinstance(args, dict):
                return args, tin, tout
    raise ExtractError("The AI service didn't return readable lease terms. Try again, or pick another model in intake settings.")


def _chunks(text_pages: list[str], budget: int) -> list[str]:
    """Pages labelled with their number, packed into chunks of at most `budget` characters (a page is never split)."""
    out, cur = [], ""
    for i, t in enumerate(text_pages, 1):
        page = f"[Page {i}]\n{t}\n"
        if cur and len(cur) + len(page) > budget:
            out.append(cur)
            cur = ""
        cur += page
    return [*out, cur] if cur else out


def _images(name: str, raw: bytes) -> list[str]:
    """Data URLs of the pages of an image or scanned PDF."""
    mt = media_type(name)
    if mt in IMAGES.values():
        return [f"data:{mt};base64,{base64.b64encode(raw).decode()}"]
    if mt != PDF:
        raise ExtractError("No text was found in this file. Upload a text PDF, a Word file or images of the pages.")
    try:
        import pypdfium2 as pdfium
    except ImportError as e:
        raise ExtractError("This PDF is a scan without text. Upload images of the pages (PNG or JPEG) or a PDF with text.") from e
    out = []
    for page in pdfium.PdfDocument(raw):
        buf = io.BytesIO()
        page.render(scale=1.5).to_pil().convert("RGB").save(buf, "JPEG", quality=85)  # ~108 dpi: typed text stays legible, far fewer image tokens than 2x PNG
        out.append(f"data:image/jpeg;base64,{base64.b64encode(buf.getvalue()).decode()}")
    return out


def cf_content(name: str, raw: bytes, text_pages: list[str], model: str) -> list[list[dict]]:
    """User content per request: the text (split to fit the context) when there is any, else the page images."""
    ask = {"type": "text", "text": f"File: {name}. Extract the leases and call {TOOL}."}
    if any(t.strip() for t in text_pages):
        budget = (CF_CTX[model] - CF_MAX_TOKENS - 20_000) * 3  # ~3 chars per token, 20k for system + tool schema
        return [[{"type": "text", "text": c}, ask] for c in _chunks(text_pages, budget)]
    return [[*({"type": "image_url", "image_url": {"url": u}} for u in _images(name, raw)), ask]]


async def _cloudflare(name: str, raw: bytes, text_pages: list[str], model: str, client: httpx.AsyncClient | None) -> dict:
    if not media_type(name):
        raise ExtractError(UPLOAD)
    s = tool_schema()
    tool = {"name": s["name"], "description": s["description"], "parameters": s["input_schema"]}
    leases: list[dict] = []
    tin = tout = 0
    for content in cf_content(name, raw, text_pages, model):
        args, i, o = await cf_call(model, SYSTEM, content, tool, client)
        tin, tout = tin + i, tout + o
        got = args.get("leases")
        if not isinstance(got, list):
            raise ExtractError("The AI service didn't return readable lease terms. Try again, or pick another model in intake settings.")
        leases += [x for x in got if isinstance(x, dict)]
    seen, merged = set(), []
    for x in leases:  # a lease spanning two chunks comes back twice: keep the first reading
        key = next((str((x.get(k) or {}).get("value") or "").strip().lower() for k in ("lease_ref", "name") if (x.get(k) or {}).get("value")), None)
        if key is None or key not in seen:
            merged.append(x)
            seen.add(key)
    mid = CF_MODELS[model]
    pin, pout = PRICES[mid]
    return {"leases": [to_item(x) for x in merged], "model": mid, "tokens": tin + tout, "cost": round((tin * pin + tout * pout) / 1e6, 6)}


async def to_markdown(name: str, raw: bytes, client: httpx.AsyncClient | None = None) -> list[str]:
    """.doc, .odt, .rtf, .xls to text with Cloudflare toMarkdown (one entry: page numbers are lost)."""
    base, headers = cf_config()
    async with _http(client) as c:
        data = await _post(c, f"{base}/tomarkdown", headers, files={"files": (name, raw, media_type(name) or "application/octet-stream")})
    res = (data.get("result") or [{}])[0]
    if res.get("format") == "error" or not (res.get("data") or "").strip():
        raise ExtractError("This file couldn't be turned into text. Save it as PDF or .docx and upload again.")
    return [res["data"]]
