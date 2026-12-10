"""IFRS rulebook: the short-term check reads the rule in force, and amendments become clean draft versions."""

from types import SimpleNamespace

import pytest

from komputy_workers.leases import common, rules
from komputy_workers.leases.rulebook import clean, read_amendment, system_prompt, tool_schema


@pytest.mark.asyncio
async def test_short_term_follows_the_rule_in_force(monkeypatch: pytest.MonkeyPatch) -> None:
    limit = {"maxTermMonths": 12, "purchaseOptionAllowed": False}

    async def params(_conn, key, _on):
        assert key == "short_term_exemption"
        return limit

    monkeypatch.setattr(rules, "params", params)
    assert await common.short_term_errors(None, "2027-01-01", "2027-12-31", {}) == {}  # 12 months exactly
    err = await common.short_term_errors(None, "2027-01-01", "2028-03-31", {})
    assert "12 months or less" in err["exemption"] and "15.0 months" in err["exemption"]
    assert "purchase option" in (await common.short_term_errors(None, "2027-01-01", "2027-06-30", {"purchaseOption": {"exists": True}}))["exemption"]
    limit = {"maxTermMonths": 18, "purchaseOptionAllowed": False}  # an amendment approved with a different limit
    assert await common.short_term_errors(None, "2027-01-01", "2028-03-31", {}) == {}


def test_amendment_changes_are_cleaned() -> None:
    keys = {"short_term_exemption"}
    c = clean({"key": "Short_Term_Exemption", "change": "new", "title": "Short-term leases", "summary": "Now 18 months.", "params_json": '{"maxTermMonths": 18}',
               "applies": "check", "effective_from": "2029-01-01", "framework": "IFRS 16", "ref": "Appendix A", "quote": "18 months or less", "page": 3}, keys)
    assert c and c["key"] == "short_term_exemption" and c["change"] == "amend" and c["params"] == {"maxTermMonths": 18}
    assert c["effective_from"].isoformat() == "2029-01-01"
    assert clean({"key": "bad key!", "title": "x", "summary": "y"}, keys) is None
    loose = clean({"key": "new_thing", "title": "T", "summary": "S", "params_json": "not json", "applies": "odd", "effective_from": "soon"}, keys)
    assert loose and loose["params"] == {} and loose["applies"] == "guidance" and loose["effective_from"] is None and loose["change"] == "new"


def test_prompt_and_schema_carry_the_rulebook() -> None:
    s = system_prompt([{"key": "short_term_exemption", "version": 1, "framework": "IFRS 16", "ref": "5(a)", "title": "Short-term", "summary": "12 months.", "params": {"maxTermMonths": 12}}])
    assert "short_term_exemption (v1" in s and '"maxTermMonths": 12' in s
    props = tool_schema()["input_schema"]["properties"]["changes"]["items"]["properties"]
    assert {"key", "change", "summary", "params_json", "effective_from", "quote"} <= set(props)


@pytest.mark.asyncio
async def test_read_amendment_with_claude() -> None:
    call = SimpleNamespace(type="tool_use", name="record_rule_changes", input={"changes": [
        {"key": "short_term_exemption", "change": "amend", "framework": "IFRS 16", "ref": "Appendix A", "title": "Short-term leases",
         "summary": "The limit is now 18 months.", "params_json": '{"maxTermMonths": 18, "purchaseOptionAllowed": false}', "applies": "check",
         "effective_from": "2029-01-01", "quote": "18 months or less", "page": 2}]})
    msg = SimpleNamespace(content=[call], usage=SimpleNamespace(input_tokens=1000, output_tokens=200))

    class Messages:
        async def create(self, **kw):
            assert kw["tool_choice"] == {"type": "tool", "name": "record_rule_changes"}
            return msg

    changes, meta = await read_amendment("amendment.docx", _docx("Short-term leases now run 18 months or less."), [], SimpleNamespace(messages=Messages()))
    assert [c["params"]["maxTermMonths"] for c in changes] == [18] and meta["model"].startswith("claude")


def _docx(text: str) -> bytes:
    import io

    from docx import Document

    d = Document()
    d.add_paragraph(text)
    buf = io.BytesIO()
    d.save(buf)
    return buf.getvalue()
