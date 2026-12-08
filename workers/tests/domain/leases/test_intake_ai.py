"""Lease intake with Workers AI: Cloudflare calls (MockTransport), retries, checks on AI values, scans, routing, mapping assist."""

import io
import json
from types import SimpleNamespace

import httpx
import pytest

from komputy_workers.leases.intake import extract as ex
from komputy_workers.leases.intake import fv, jobs
from komputy_workers.leases.intake.checks import check
from komputy_workers.leases.intake.extract import ExtractError, extract, tool_schema
from komputy_workers.leases.intake.form import summary_form
from komputy_workers.leases.intake.sheets import ai_mapping, auto_mapping, needs_assist
from tests.domain.leases.test_intake import ev, fake_client


@pytest.fixture(autouse=True)
def cf_env(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("CF_ACCOUNT_ID", "acc")
    monkeypatch.setenv("CF_AI_TOKEN", "tok")
    monkeypatch.setenv("CF_AI_GATEWAY", "gw")
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    monkeypatch.setattr(ex, "RETRY_DELAY", 0)


def lease(**over) -> dict:
    out = {k: ev(None, None, None, "high") for k in tool_schema()["input_schema"]["properties"]["leases"]["items"]["properties"]}
    out |= {"payments": [], "options": [], "components": []}
    return out | over


def completion(args) -> dict:
    a = args if isinstance(args, str) else json.dumps(args)
    return {"choices": [{"message": {"tool_calls": [{"function": {"name": "record_leases", "arguments": a}}]}}], "usage": {"prompt_tokens": 1000, "completion_tokens": 100}}


def cf_client(*responses, seen: list | None = None) -> httpx.AsyncClient:
    it = iter(responses)

    def handle(req: httpx.Request) -> httpx.Response:
        if seen is not None:
            seen.append(req)
        r = next(it)
        return r if isinstance(r, httpx.Response) else httpx.Response(200, json=r)

    return httpx.AsyncClient(transport=httpx.MockTransport(handle))


async def test_cloudflare_happy_path_same_shape_as_claude() -> None:
    l1 = lease(name=ev("Unit 4", 2, "Unit 4"), payments=[{"from": ev("2027-01-01"), "to": ev(None), "amount": ev("500"), "frequency": ev("monthly"), "kind": ev("fixed"), "index_name": ev(None), "index_base": ev(None)}])
    seen: list[httpx.Request] = []
    res = await extract("c.pdf", b"%PDF", ["page one", "Unit 4"], "qwen", client=cf_client(completion({"leases": [l1]}), seen=seen))
    fields, arrays = res["leases"][0]
    assert fields["name"] == {"value": "Unit 4", "source": "ai", "page": 2, "quote": "Unit 4", "confidence": "high"}
    assert arrays["payments"][0]["amount"]["value"] == "500" and fields["lessor"]["value"] is None
    assert res["model"] == "@cf/qwen/qwen3.8-27b" and res["tokens"] == 1100 and res["cost"] == round((1000 * 0.45 + 100 * 3.2) / 1e6, 6)
    req = seen[0]
    body = json.loads(req.content)
    assert str(req.url).endswith("/accounts/acc/ai/v1/chat/completions") and req.headers["authorization"] == "Bearer tok" and req.headers["cf-aig-gateway-id"] == "gw"
    assert body["tool_choice"] == {"type": "function", "function": {"name": "record_leases"}} and body["temperature"] == 0
    assert [p["type"] for p in body["messages"][1]["content"]] == ["text", "text"] and "[Page 2]\nUnit 4" in body["messages"][1]["content"][0]["text"]


async def test_cloudflare_invalid_json_retries_then_fails() -> None:
    ok = await extract("c.docx", b"", ["t"], "llama", client=cf_client(completion("{not json"), completion({"leases": [lease()]})))
    assert len(ok["leases"]) == 1 and ok["tokens"] == 2200
    with pytest.raises(ExtractError, match="readable lease terms"):
        await extract("c.docx", b"", ["t"], "qwen", client=cf_client(completion("{bad"), {"choices": [{"message": {"content": "hi"}}]}))


async def test_cloudflare_5xx_retries_once_then_fails() -> None:
    with pytest.raises(ExtractError, match="Couldn't reach the AI service"):
        await extract("c.docx", b"", ["t"], "qwen", client=cf_client(httpx.Response(503), httpx.Response(429)))
    res = await extract("c.docx", b"", ["t"], "qwen", client=cf_client(httpx.Response(500), completion({"leases": [lease()]})))
    assert len(res["leases"]) == 1


async def test_missing_env(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("CF_AI_TOKEN")
    with pytest.raises(ExtractError, match="CF_AI_TOKEN"):
        await extract("c.docx", b"", ["t"], "qwen")
    monkeypatch.delenv("CF_ACCOUNT_ID")
    with pytest.raises(ExtractError, match="CF_ACCOUNT_ID"):
        await extract("c.docx", b"", ["t"], "legacy-model")


async def test_chunks_merge_by_ref() -> None:
    a = lease(lease_ref=ev("L-1"))
    pages = ["x" * 400_000, "y" * 400_000]  # two chunks for llama (131k context)
    res = await extract("c.docx", b"", pages, "llama", client=cf_client(completion({"leases": [a]}), completion({"leases": [a, lease(lease_ref=ev("L-2"))]})))
    assert [f["lease_ref"]["value"] for f, _ in res["leases"]] == ["L-1", "L-2"]


def test_derived_flag_lowers_confidence_and_warns() -> None:
    fields, arrays = ex.to_item(lease(end_date={**ev("2031-12-31", 1, "a term of five years"), "derived": True}))
    assert fields["end_date"]["confidence"] == "low" and fields["end_date"]["note"] == ex.DERIVED
    issues, status = check(fields, arrays, "a term of five years")
    assert {"field": "end_date", "level": "warning", "message": ex.DERIVED} in issues and status != "ready"
    assert not any("isn't written in the quoted" in i["message"] for i in issues)


def test_value_in_quote() -> None:
    text = "Rent of RWF 4,500,000.00 per month from 1 January 2027. Deposit 900."
    f = {
        "commencement_date": fv("2027-01-01", "ai", 1, "from 1 January 2027", "high"),
        "end_date": fv("2027-02-01", "ai", 1, "from 1 January 2027", "high"),
        "deposit": fv("9000", "ai", 1, "Deposit 900", "high"),
        "incentives": fv("4500000", "ai", 1, "RWF 4,500,000.00", "high"),
    }
    issues, _ = check(f, {"payments": [], "options": [], "components": []}, text)
    bad = {i["field"] for i in issues if "isn't written in the quoted" in i["message"]}
    assert bad == {"end_date", "deposit"} and f["deposit"]["confidence"] == "low" and f["commencement_date"]["confidence"] == "high"


def test_scan_downgrades_ai_fields() -> None:
    f = {"name": fv("Unit 4", "ai", 1, "Unit 4", "high"), "lessor": fv("Acme", "user")}
    issues, _status = check(f, {"payments": [], "options": [], "components": []}, None, scan=True)
    assert f["name"]["confidence"] == "medium" and "confidence" not in f["lessor"]
    assert [i["message"] for i in issues if i["field"] == "document"] == ["Read from a scan: the quotes can't be checked automatically."]


def test_ready_needs_high_confidence_required_fields() -> None:
    f = {
        "name": fv("HQ", "sheet"), "asset_class": fv("property", "sheet"), "lessor": fv("Acme", "ai", 1, "Acme", "medium"),
        "currency": fv("USD", "sheet"), "commencement_date": fv("2027-01-01", "sheet"), "end_date": fv("2027-12-31", "sheet"),
        "frequency": fv("monthly", "sheet"), "timing": fv("advance", "sheet"),
    }
    pays = [{"from": fv("2027-01-01", "sheet"), "to": fv("2027-12-31", "sheet"), "amount": fv("10", "sheet"), "kind": fv("fixed", "sheet")}]
    assert check(f, {"payments": pays, "options": [], "components": []})[1] == "needs_review"
    f["lessor"]["confidence"] = "high"
    assert check(f, {"payments": pays, "options": [], "components": []})[1] == "ready"


async def test_fallback_marks_disagreements(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("ANTHROPIC_API_KEY", "k")
    weak = lease(name=ev("Unit 4"), lessor=ev("Acme Ltd"))
    strong = lease(name=ev("Unit 4"), lessor=ev("Beta Ltd"), currency=ev("USD"))
    msg = SimpleNamespace(stop_reason="tool_use", model="claude-sonnet-5-5", content=[SimpleNamespace(type="tool_use", name="record_leases", input={"leases": [strong]})],
                          usage=SimpleNamespace(input_tokens=10, output_tokens=5, cache_read_input_tokens=0, cache_creation_input_tokens=0))
    res = await extract("c.docx", b"", ["t"], "qwen", fallback=True, client=cf_client(completion({"leases": [weak]})), claude_client=fake_client(msg, {}))
    fields, _ = res["leases"][0]
    assert res["model"] == "qwen+sonnet" and res["tokens"] == 1115
    assert fields["lessor"]["value"] == "Beta Ltd" and fields["lessor"]["confidence"] == "low" and fields["lessor"]["note"] == ex.DISAGREE
    assert "note" not in fields["name"]


# ─── Routing (jobs.read_document) ──────────────────────────────────────────

ENT = SimpleNamespace(intake_ai_enabled=True, intake_model="qwen")  # no intake_fallback: before the migration


@pytest.fixture
def calls(monkeypatch: pytest.MonkeyPatch) -> list:
    seen: list = []

    async def fake_extract(name, raw, text, model, fallback):
        seen.append((name, text, model, fallback))
        return {"leases": [({}, {})], "model": "m", "tokens": 1, "cost": 0}

    async def fake_md(name, raw):
        return ["# converted"]

    monkeypatch.setattr(jobs, "extract", fake_extract)
    monkeypatch.setattr(jobs, "to_markdown", fake_md)
    return seen


def docx_bytes(text: str) -> bytes:
    import docx

    d = docx.Document()
    d.add_paragraph(text)
    buf = io.BytesIO()
    d.save(buf)
    return buf.getvalue()


def text_pdf(text: str) -> bytes:
    from reportlab.pdfgen import canvas

    buf = io.BytesIO()
    c = canvas.Canvas(buf)
    c.drawString(72, 720, text)
    c.save()
    return buf.getvalue()


async def test_routing(calls: list) -> None:
    _l, meta, text, scan = await jobs.read_document("a.docx", docx_bytes("Lease of Unit 4"), ENT)
    assert text == ["Lease of Unit 4"] and not scan and meta["model"] == "m" and calls[-1][2:] == ("qwen", False)
    _l, _m, text, scan = await jobs.read_document("a.pdf", text_pdf("Lease of Unit 4"), ENT)
    assert "Unit 4" in text[0] and not scan
    _l, _m, text, scan = await jobs.read_document("a.png", b"\x89PNG", ENT)
    assert text == [] and scan
    _l, _m, text, scan = await jobs.read_document("a.odt", b"odt", ENT)
    assert text == ["# converted"] and not scan
    n = len(calls)
    leases, meta, _t, scan = await jobs.read_document("form.pdf", summary_form(), SimpleNamespace(intake_ai_enabled=False))
    assert len(calls) == n and meta == {} and not scan and len(leases) == 1
    with pytest.raises(ExtractError, match="off for this workspace"):
        await jobs.read_document("a.odt", b"", SimpleNamespace(intake_ai_enabled=False))
    with pytest.raises(ExtractError, match="Upload a PDF"):
        await jobs.read_document("a.zip", b"", ENT)


def test_cloudflare_sends_images_without_text() -> None:
    [content] = ex.cf_content("a.png", b"\x89PNG", [], "qwen")
    assert content[0]["image_url"]["url"].startswith("data:image/png;base64,")


# ─── Sheets mapping assist ─────────────────────────────────────────────────


async def test_mapping_assist_only_fills_gaps() -> None:
    sheets = [("Leases", [["Lease ref", "Lease name", "Bailleur", "Debut", "Weird"], ["L1", "HQ", "Acme", "x", "y"]])]
    mapping = auto_mapping(sheets)
    cols = mapping[0]["columns"]
    assert needs_assist(mapping) and cols["Lease name"] == "name" and cols["Bailleur"] is None
    answer = {"columns": [
        {"sheet": "Leases", "header": "Bailleur", "key": "lessor"},
        {"sheet": "Leases", "header": "Lease name", "key": "notes"},  # already mapped: kept
        {"sheet": "Leases", "header": "Debut", "key": "name"},  # key taken on this sheet
        {"sheet": "Leases", "header": "Weird", "key": "not_a_key"},
        {"sheet": "Nope", "header": "X", "key": "lessor"},
    ]}
    seen: list[httpx.Request] = []
    out = await ai_mapping(sheets, mapping, cf_client(completion(answer), seen=seen))
    assert out["filled"] == 1 and cols == {"Lease ref": "lease_ref", "Lease name": "name", "Bailleur": "lessor", "Debut": None, "Weird": None}
    body = json.loads(seen[0].content)
    assert body["model"] == "@cf/meta/llama-4-scout-17b-16e-instruct" and json.loads(body["messages"][1]["content"][0]["text"])[0]["rows"] == [["L1", "HQ", "Acme", "x", "y"]]
