"""Rulebook amendments: Komputy staff upload an amendment (or a new standard); the AI reads it against the provisions in
force and proposes draft versions (new, amended or withdrawn provisions) with the clause each comes from. Nothing applies
until staff approve a draft with its effective date."""

import json
import os
import re
from datetime import date
from typing import Any

from sqlalchemy import func, select

from komputy_workers.contracts import LeasesRulebookExtractPayload
from komputy_workers.leases.common import new_id
from komputy_workers.leases.intake.documents import media_type, pages
from komputy_workers.leases.intake.extract import MODELS, PRICES, ExtractError, cf_call, content_block
from komputy_workers.leases.rules import tables
from komputy_workers.runtime.db import metadata, system_tx
from komputy_workers.runtime.registry import JobContext, job
from komputy_workers.runtime.storage import get_bytes

TOOL = "record_rule_changes"
APPLIES = ["calculation", "check", "disclosure", "guidance"]
KEY = re.compile(r"^[a-z][a-z0-9_]{2,63}$")


def _nullable(kind: str) -> dict:
    return {"type": [kind, "null"]}


def tool_schema() -> dict:
    change = {
        "type": "object",
        "additionalProperties": False,
        "properties": {
            "key": {"type": "string"},
            "change": {"type": "string", "enum": ["new", "amend", "withdraw"]},
            "framework": {"type": "string"},
            "ref": {"type": "string"},
            "title": {"type": "string"},
            "summary": {"type": "string"},
            "params_json": {"type": "string"},
            "applies": {"type": "string", "enum": APPLIES},
            "effective_from": _nullable("string"),
            "quote": _nullable("string"),
            "page": _nullable("integer"),
        },
        "required": ["key", "change", "framework", "ref", "title", "summary", "params_json", "applies", "effective_from", "quote", "page"],
    }
    return {
        "name": TOOL,
        "description": "Record every change the document makes to the rulebook. Call it exactly once; an empty list when nothing changes for lessees.",
        "strict": True,
        "input_schema": {"type": "object", "additionalProperties": False, "properties": {"changes": {"type": "array", "items": change}}, "required": ["changes"]},
    }


def system_prompt(current: list[dict]) -> str:
    rules = "\n".join(f"- {r['key']} (v{r['version']}, {r['framework']} {r['ref']}): {r['title']}. {r['summary']} params={json.dumps(r['params'])}" for r in current)
    return f"""You maintain the IFRS rulebook of a lease accounting system used by lessees. Call the {TOOL} tool once.

The rulebook in force:
{rules or "- (empty)"}

The document is an amendment to IFRS 16, a new or revised standard (such as IFRS 18 or the IFRS for SMEs Accounting
Standard), or similar. Return one change for each provision it adds, changes or removes that affects how a lessee
recognises, measures, presents or discloses leases. Ignore lessor-only requirements.
- key: the existing key when the document changes that provision, otherwise a new snake_case key.
- change: amend for an existing key, new for a new one, withdraw when the provision no longer applies.
- summary: two to four plain sentences in your own words, saying what a lessee now does. Never copy the standard's text.
- params_json: a JSON object. For amend, start from the current params and change only what the document changes
  (for example a different month limit). "{{}}" when the provision has no parameters.
- ref: the paragraphs, as the document numbers them. effective_from: the date the change applies from (YYYY-MM-DD),
  null when not stated. quote: one short clause copied exactly from the document that supports the change; page: its page.
Return no changes when the document doesn't affect lessee accounting."""


def clean(c: dict, current_keys: set[str]) -> dict | None:
    """A proposed change as an ifrs_rules draft, or None when it can't be one."""
    key = str(c.get("key") or "").strip().lower()
    if not KEY.match(key) or not str(c.get("title") or "").strip() or not str(c.get("summary") or "").strip():
        return None
    try:
        params = json.loads(c.get("params_json") or "{}")
    except ValueError:
        params = {}
    eff = str(c.get("effective_from") or "")
    try:
        eff_d = date.fromisoformat(eff)
    except ValueError:
        eff_d = None
    change = c.get("change") if c.get("change") in ("new", "amend", "withdraw") else ("amend" if key in current_keys else "new")
    if change == "new" and key in current_keys:
        change = "amend"
    return {
        "key": key, "change": change, "framework": str(c.get("framework") or "IFRS 16")[:32], "ref": str(c.get("ref") or "")[:200],
        "title": str(c["title"]).strip()[:200], "summary": str(c["summary"]).strip()[:4000], "params": params if isinstance(params, dict) else {},
        "applies": c.get("applies") if c.get("applies") in APPLIES else "guidance", "effective_from": eff_d,
        "quote": (str(c.get("quote") or "").strip() or None), "page": c.get("page") if isinstance(c.get("page"), int) else None,
    }


async def read_amendment(name: str, raw: bytes, current: list[dict], client: Any = None) -> tuple[list[dict], dict]:
    """(changes, {model, cost}). Claude reads the file itself (scans too); without it, Workers AI reads the text."""
    if not media_type(name):
        raise ExtractError("Upload the amendment as a PDF or Word file.")
    text = pages(name, raw)
    system, tool = system_prompt(current), tool_schema()
    ask = {"type": "text", "text": f"File: {name}. Record the changes to the rulebook with {TOOL}."}
    if os.environ.get("ANTHROPIC_API_KEY") or client is not None:
        import anthropic

        client = client or anthropic.AsyncAnthropic(timeout=600, max_retries=3)
        mid = MODELS["sonnet"]
        try:
            msg = await client.messages.create(
                model=mid, max_tokens=16000, system=system, tools=[tool], tool_choice={"type": "tool", "name": TOOL},
                messages=[{"role": "user", "content": [content_block(name, raw, text), ask]}],
            )
        except anthropic.APIError as e:
            raise ExtractError(f"Claude couldn't read this file ({getattr(e, 'status_code', 'error')}). Try again later.") from e
        call = next((b for b in msg.content if getattr(b, "type", "") == "tool_use" and b.name == TOOL), None)
        changes = (call.input or {}).get("changes") if call else None
        pin, pout = PRICES[mid]
        cost = ((msg.usage.input_tokens or 0) * pin + (msg.usage.output_tokens or 0) * pout) / 1e6
        model = mid
    else:
        if not any(t.strip() for t in text):
            raise ExtractError("This file has no text layer. Upload a text PDF or a Word file.")
        body = "\n".join(f"[Page {i}]\n{t}" for i, t in enumerate(text, 1))[:400_000]
        fn = {"name": tool["name"], "description": tool["description"], "parameters": tool["input_schema"]}
        args, tin, tout = await cf_call("qwen", system, [{"type": "text", "text": body}, ask], fn)
        changes = args.get("changes")
        model = "qwen"
        from komputy_workers.leases.intake.extract import CF_MODELS

        pin, pout = PRICES[CF_MODELS["qwen"]]
        cost = (tin * pin + tout * pout) / 1e6
    if not isinstance(changes, list):
        raise ExtractError("The AI didn't return readable changes. Try again.")
    keys = {r["key"] for r in current}
    return [x for x in (clean(c, keys) for c in changes if isinstance(c, dict)) if x], {"model": model, "cost": f"{cost:.6f}"}


async def current_rules(conn: Any) -> list[dict]:
    """The latest approved version of each provision (whatever its effective date)."""
    t = metadata.tables["ifrs_rules"]
    rows = (await conn.execute(select(t).where(t.c.status == "approved").order_by(t.c.key, t.c.version))).all()
    latest = {r.key: r for r in rows}
    return [
        {"key": r.key, "version": r.version, "framework": r.framework, "ref": r.ref, "title": r.title, "summary": r.summary, "params": r.params or {}}
        for r in latest.values() if r.change != "withdraw"
    ]


@job("leases.rulebook_extract")
async def rulebook_extract(p: LeasesRulebookExtractPayload, ctx: JobContext) -> dict:
    async with system_tx() as conn:
        if not await tables(conn):
            return {"proposals": 0}
        ut, ft = metadata.tables["ifrs_rule_uploads"], metadata.tables["files"]
        u = (await conn.execute(select(ut).where(ut.c.id == p.uploadId))).first()
        if u is None or u.status != "reading":
            return {"proposals": 0}
        f = (await conn.execute(select(ft).where(ft.c.id == u.file_id))).first()
        current = await current_rules(conn)
    try:
        if f is None:
            raise ExtractError("The uploaded file is missing. Upload it again.")
        changes, meta = await read_amendment(u.file_name, await get_bytes(f.key), current)
    except Exception as e:  # any failure must leave the upload failed with a reason, never stuck on "reading"
        msg = str(e) if isinstance(e, ExtractError) else "The document couldn't be read. Try again."
        async with system_tx() as conn:
            await conn.execute(ut.update().where(ut.c.id == u.id).values(status="failed", message=msg[:500]))
        if not isinstance(e, ExtractError):
            raise
        return {"proposals": 0}
    async with system_tx() as conn:
        rt = metadata.tables["ifrs_rules"]
        for c in changes:
            n = (await conn.execute(select(func.max(rt.c.version)).where(rt.c.key == c["key"]))).scalar() or 0
            await conn.execute(rt.insert().values(
                id=new_id(), key=c["key"], version=n + 1, framework=c["framework"], ref=c["ref"] or "-", title=c["title"], summary=c["summary"],
                params=c["params"], applies=c["applies"], change=c["change"], effective_from=c["effective_from"] or date.today(), status="draft",
                source=u.file_name, upload_id=u.id, quote=c["quote"], page=c["page"], created_by=p.requestedBy,
            ))
        await conn.execute(ut.update().where(ut.c.id == u.id).values(
            status="done", proposals=len(changes), model=meta["model"], cost=meta["cost"],
            message=None if changes else "Nothing in this document changes how lessees account for leases."))
    return {"proposals": len(changes)}


__all__ = ["clean", "read_amendment", "rulebook_extract", "system_prompt", "tool_schema"]
