"""Lease intake: sheet mapping (template, foreign layout, ledger), checks, Komputy form, extraction (mocked Claude), step rents."""

import io
from pathlib import Path
from types import SimpleNamespace

import pytest
import xlsxwriter

from komputy_workers.leases.intake import fv
from komputy_workers.leases.intake.checks import check, coverage, to_date
from komputy_workers.leases.intake.commit import payment_rule
from komputy_workers.leases.intake.extract import ExtractError, extract, tool_schema
from komputy_workers.leases.intake.form import read_form, summary_form
from komputy_workers.leases.intake.sheets import PRESETS, auto_mapping, build_items, read_sheets, template_v2


def xlsx(sheets: dict[str, list[list]]) -> bytes:
    buf = io.BytesIO()
    wb = xlsxwriter.Workbook(buf, {"in_memory": True})
    for name, rows in sheets.items():
        ws = wb.add_worksheet(name)
        for i, r in enumerate(rows):
            ws.write_row(i, 0, r)
    wb.close()
    return buf.getvalue()


def items_of(raw: bytes, name: str = "f.xlsx", preset: str | None = None) -> tuple[list[dict], list[dict]]:
    sheets = read_sheets(name, raw)
    m = auto_mapping(sheets, PRESETS.get(preset or ""))
    return m, build_items(sheets, m)


def test_template_samples_are_under_their_headings() -> None:
    """The shipped file too: a row two cells short once put the discount rate under the yearly increase."""
    shipped = Path(__file__).parents[4] / "api/src/modules/leases/intake/assets/komputy_leases_template_v2.xlsx"
    for raw in (template_v2(), shipped.read_bytes()):
        head, *rows = dict(read_sheets("template.xlsx", raw))["Leases"][:3]
        fleet = dict(zip(head, rows[1], strict=False))
        assert (fleet["discount_rate_pct"], fleet["exemption"], fleet["purchase_option_certain"]) == ("14.5", "none", "true")


def test_template_v2_roundtrip() -> None:
    m, items = items_of(template_v2(), "template.xlsx")
    roles = {x["sheet"]: x["role"] for x in m}
    assert roles == {"Lists": "ignore", "Leases": "leases", "Payments": "payments", "Options": "options", "Components": "components", "Documents": "documents", "Help": "ignore"}
    assert all(v is not None for v in next(x for x in m if x["sheet"] == "Leases")["columns"].values())
    hq = next(i for i in items if i["ref"] == "HQ-01")
    assert len(hq["arrays"]["payments"]) == 2 and hq["arrays"]["payments"][1]["kind"]["value"] == "index_linked"
    assert hq["arrays"]["options"][0]["kind"]["value"] == "extension"
    assert hq["arrays"]["components"][0]["kind"]["value"] == "non_lease"
    assert hq["file_name"] == "HQ-01 lease agreement.pdf"
    issues, status = check(hq["fields"], hq["arrays"], None, "RWF")
    assert status == "ready", issues


def test_foreign_layout_synonyms_fuzzy_and_sniffing() -> None:
    raw = xlsx({"Export": [
        ["Contract No", "Asset Description", "Landlord", "Category", "Ccy", "Lease Start", "Expiry Date", "Monthly Rent", "Payment Frequency", "In advance or arrears", "Incremental borrowing rate", "Region code"],
        ["C-100", "Warehouse", "Acme Ltd", "property", "USD", "01/02/2027", "31/01/2032", "12,500.00", "Monthly", "In advance", "9.5", "EA"],
    ]})
    m, [it] = items_of(raw)
    cols = m[0]["columns"]
    assert cols["Contract No"] == "lease_ref" and cols["Landlord"] == "lessor" and cols["Lease Start"] == "commencement_date"
    assert cols["Monthly Rent"] == "payments.amount" and cols["Region code"] is None
    issues, status = check(it["fields"], it["arrays"], None, "USD")
    assert it["fields"]["commencement_date"]["value"] == "2027-02-01" and it["fields"]["timing"]["value"] == "advance"
    assert it["arrays"]["payments"][0]["amount"]["value"] == "12500.00"
    assert it["attributes"] == {"Region code": "EA"}
    assert status == "ready", issues


def test_payment_ledger_layout() -> None:
    raw = xlsx({"Ledger": [
        ["Lease ID", "Lease name", "Lessor", "Asset type", "Currency", "Start", "End", "Payment date", "Amount", "Timing"],
        *[["V-1", "Van", "Fleet Co", "vehicles", "USD", "2027-01-01", "2027-12-31", f"2027-{m:02d}-01", 1000, "advance"] for m in range(1, 13)],
    ]})
    m, [it] = items_of(raw, preset="payment_ledger")
    assert m[0]["role"] == "payments"
    assert len(it["arrays"]["payments"]) == 12 and it["fields"]["lessor"]["value"] == "Fleet Co"
    it["fields"]["frequency"] = fv("monthly", "user")
    rule, manual = payment_rule(it["fields"], it["arrays"]["payments"])
    assert rule is None and len(manual) == 12


def test_checks_errors_and_coverage() -> None:
    fields = {k: fv(v, "ai", 1, q, "high") for k, v, q in [
        ("name", "Shop", "the Shop"), ("asset_class", "property", None), ("lessor", "L", None), ("currency", "USD", None),
        ("commencement_date", "2027-01-01", None), ("end_date", "2026-12-31", None), ("frequency", "monthly", None),
        ("timing", "advance", None), ("discount_rate_pct", "0.05", None)]}
    pays = [{"from": fv("2027-01-01", "ai"), "to": fv("2027-06-30", "ai"), "amount": fv("abc", "ai"), "kind": fv("fixed", "ai")}]
    issues, status = check(fields, {"payments": pays}, "Lease of THE   shop. Rent in EUR.", "USD")
    msgs = " ".join(i["message"] for i in issues)
    assert status == "error"
    assert "End date must be after" in msgs and "looks like a decimal" in msgs and "isn't a valid amount" in msgs and "also mentions EUR" in msgs
    assert fields["name"]["confidence"] == "high"  # quote found despite case and spacing
    fields["name"]["quote"] = "not in the text"
    check(fields, {"payments": pays}, "Lease of the shop", "USD")
    assert fields["name"]["confidence"] == "low"


def test_coverage_gaps_and_overlaps() -> None:
    p = lambda f, t: {"from": fv(f, "sheet"), "to": fv(t, "sheet"), "kind": fv("fixed", "sheet")}  # noqa: E731
    assert coverage([p("2027-01-01", "2027-12-31"), p("2028-01-01", "2028-12-31")], "2027-01-01", "2028-12-31") == []
    msgs = [i["message"] for i in coverage([p("2027-03-01", "2027-12-31"), p("2027-12-01", "2028-06-30")], "2027-01-01", "2028-12-31")]
    assert any("rent free" in m for m in msgs) and any("overlap" in m for m in msgs) and any("stop before" in m for m in msgs)
    assert to_date("45658") == "2025-01-01"


def test_payment_rule_steps() -> None:
    fields = {"commencement_date": fv("2027-01-01", "sheet"), "end_date": fv("2029-12-31", "sheet"), "timing": fv("arrears", "sheet")}
    pays = [
        {"from": fv("2027-04-01", "s"), "to": fv("2027-12-31", "s"), "amount": fv("100", "s"), "frequency": fv("monthly", "s"), "kind": fv("fixed", "s")},
        {"from": fv("2028-01-01", "s"), "to": fv("2028-12-31", "s"), "amount": fv("110", "s"), "frequency": fv("monthly", "s"), "kind": fv("fixed", "s")},
        {"from": fv("2029-01-01", "s"), "to": fv("2029-12-31", "s"), "amount": fv("50", "s"), "frequency": fv("monthly", "s"), "kind": fv("variable", "s")},
    ]
    rule, manual = payment_rule(fields, pays)
    assert manual == [] and rule["amount"] == "100" and rule["timing"] == "arrears"
    assert rule["amountSteps"] == [{"from": "2027-01-01", "amount": "0"}, {"from": "2027-04-01", "amount": "100"}, {"from": "2028-01-01", "amount": "110"}, {"from": "2029-01-01", "amount": "0"}]
    from komputy_workers.leases.domain.engine import build_cash_flows

    flows = build_cash_flows({"commencementDate": "2027-01-01", "endDate": "2029-12-31", "paymentRule": rule})
    assert sum(f.amount for f in flows) == 9 * 100 + 12 * 110


def test_form_read_back() -> None:
    from pypdf import PdfReader, PdfWriter

    w = PdfWriter(clone_from=PdfReader(io.BytesIO(summary_form())))
    vals = {"name": "Depot", "commencement_date": "2027-01-01", "payments.1.amount": "900", "payments.1.from": "2027-01-01", "options.1.kind": "extension"}
    for page in w.pages:
        w.update_page_form_field_values(page, vals, auto_regenerate=False)
    buf = io.BytesIO()
    w.write(buf)
    fields, arrays = read_form(buf.getvalue())
    assert fields["name"] == {"value": "Depot", "source": "form", "confidence": "high"}
    assert arrays["payments"][0]["amount"]["value"] == "900" and arrays["options"][0]["kind"]["value"] == "extension"
    assert read_form(template_v2()) is None


class FakeStream:
    def __init__(self, msg):
        self.msg = msg

    async def __aenter__(self):
        return self

    async def __aexit__(self, *a):
        return False

    async def get_final_message(self):
        return self.msg


def fake_client(msg, seen: dict):
    def stream(**kw):
        seen.update(kw)
        return FakeStream(msg)

    return SimpleNamespace(beta=SimpleNamespace(messages=SimpleNamespace(stream=stream)))


def ev(v, page=1, quote=None, c="high"):
    return {"value": v, "page": page, "quote": quote, "confidence": c}


async def test_extract_mocked_two_leases() -> None:
    lease = {k: ev(None, None, None, "high") for k in tool_schema()["input_schema"]["properties"]["leases"]["items"]["properties"]}
    lease |= {"name": ev("Unit 4", 2, "Unit 4"), "payments": [{"from": ev("2027-01-01"), "to": ev(None), "amount": ev("500"), "frequency": ev("monthly"), "kind": ev("fixed"), "index_name": ev(None), "index_base": ev(None)}], "options": [], "components": []}
    msg = SimpleNamespace(
        stop_reason="tool_use", model="claude-opus-5-5",
        content=[SimpleNamespace(type="tool_use", name="record_leases", input={"leases": [lease, lease]})],
        usage=SimpleNamespace(input_tokens=1000, output_tokens=200, cache_read_input_tokens=0, cache_creation_input_tokens=0),
    )
    seen: dict = {}
    res = await extract("c.pdf", b"%PDF-1.4", [], "opus", client=fake_client(msg, seen))
    assert len(res["leases"]) == 2 and res["tokens"] == 1200 and res["model"] == "claude-opus-5-5"
    fields, arrays = res["leases"][0]
    assert fields["name"] == {"value": "Unit 4", "source": "ai", "page": 2, "quote": "Unit 4", "confidence": "high"}
    assert fields["lessor"]["value"] is None and arrays["payments"][0]["amount"]["value"] == "500"
    assert seen["messages"][0]["content"][0]["type"] == "document" and seen["system"][0]["cache_control"] == {"type": "ephemeral"}
    assert seen["tools"][0]["strict"] is True and seen["model"] == "claude-opus-5-5"


async def test_extract_errors(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    with pytest.raises(ExtractError, match="ANTHROPIC_API_KEY"):
        await extract("c.pdf", b"x", [])
    refused = SimpleNamespace(stop_reason="refusal", content=[], usage=None, model="m")
    with pytest.raises(ExtractError, match="declined"):
        await extract("c.pdf", b"x", [], client=fake_client(refused, {}))


def test_fixed_escalation_reaches_the_engine() -> None:
    """A '5% every year' clause must become a fixed_pct rule, not a flat rent (it used to be dropped as 'none')."""
    from komputy_workers.leases.domain.engine import build_cash_flows, compute

    fields = {"commencement_date": fv("2026-01-01", "ai"), "end_date": fv("2028-12-31", "ai"), "timing": fv("advance", "ai"),
              "escalation_pct": fv("5", "ai"), "escalation_every_months": fv("", "ai")}
    pays = [{"from": fv("2026-01-01", "ai"), "to": fv("", "ai"), "amount": fv("1000", "ai"), "frequency": fv("monthly", "ai"), "kind": fv("fixed", "ai")}]
    rule, _ = payment_rule(fields, pays)
    assert rule["escalation"] == {"type": "fixed_pct", "pct": "0.05", "everyMonths": 12}
    terms = {"commencementDate": "2026-01-01", "endDate": "2028-12-31", "paymentRule": rule}
    amounts = [f.amount for f in build_cash_flows(terms)]
    assert str(amounts[0]) == "1000.00" and str(amounts[12]) == "1050.00" and str(amounts[24]) == "1102.50"
    flat = {**terms, "paymentRule": {**rule, "escalation": {"type": "none"}}}
    run = lambda t: compute([{"start": "2026-01-01", "terms": t, "rate": "0.1", "event": "initial"}])  # noqa: E731
    esc, base = run(terms), run(flat)
    assert esc.ok and esc.segments[0].L0 > base.segments[0].L0


def test_escalation_checks() -> None:
    base = {"name": fv("A", "user"), "asset_class": fv("property", "user"), "lessor": fv("L", "user"), "currency": fv("USD", "user"),
            "commencement_date": fv("2026-01-01", "user"), "end_date": fv("2027-12-31", "user"), "frequency": fv("monthly", "user"),
            "timing": fv("advance", "user")}
    pay = {"from": fv("2026-01-01", "user"), "to": fv("", "user"), "amount": fv("100", "user"), "frequency": fv("monthly", "user"), "kind": fv("fixed", "user")}
    issues, _ = check({**base, "escalation_pct": fv("75", "user")}, {"payments": [pay]}, None, "USD")
    assert any(i["field"] == "escalation_pct" and i["level"] == "error" for i in issues)
    issues, _ = check({**base, "escalation_pct": fv("3", "user"), "escalation_every_months": fv("x", "user")}, {"payments": [pay]}, None, "USD")
    assert any(i["field"] == "escalation_every_months" for i in issues)
    issues, status = check({**base, "escalation_pct": fv("3", "user")}, {"payments": [pay]}, None, "USD")
    assert status == "ready", issues


# ─── Amendments: a document that changes a lease already in Komputy ─────────────────────────────────


def test_amendment_checks_skip_new_lease_rules() -> None:
    from komputy_workers.leases.intake.checks import amend_checks

    amend = {"document_kind": fv("amendment", "user"), "change_kind": fv("index", "user"), "effective_date": fv("2027-01-01", "user"),
             "new_rent": fv("1050", "user")}
    issues, status = check(amend, {"payments": [], "options": [], "components": []}, None, "USD")
    assert status == "ready", issues  # no commencement date, lessor or payment lines needed for a change
    assert {i["field"] for i in amend_checks({**amend, "new_rent": fv("", "user")})} == {"new_rent"}
    assert {i["field"] for i in amend_checks({"document_kind": fv("amendment", "user")})} == {"effective_date", "change_kind"}
    term = {**amend, "change_kind": fv("term", "user"), "new_rent": fv("", "user"), "new_end_date": fv("2026-06-30", "user")}
    assert [i["message"] for i in amend_checks(term)] == ["The new end date must be after the change takes effect."]
    mod = {**amend, "change_kind": fv("modification", "user"), "new_rent": fv("", "user")}
    assert [i["field"] for i in amend_checks(mod)] == ["change_kind"]
    assert [i["field"] for i in amend_checks({**mod, "space_reduction_pct": fv("150", "user")})] == ["space_reduction_pct"]
    assert amend_checks({**mod, "space_reduction_pct": fv("40", "user")}) == []
    _, status = check({**amend, "change_kind": fv("Index", "ai", confidence="high")}, {"payments": []}, None, "USD")
    assert status == "ready"


def test_amendment_finds_its_lease() -> None:
    from komputy_workers.leases.intake.amend import DETAILS, REF, best_match

    leases = [
        {"id": "a", "refs": {"l0001", "hq01"}, "lessor": "kivuproperties", "words": {"kigali", "heights", "office"}},
        {"id": "b", "refs": {"l0002"}, "lessor": "kivuproperties", "words": {"musanze", "depot"}},
        {"id": "c", "refs": {"l0003"}, "lessor": "rwandarealestate", "words": {"kigali", "warehouse"}},
    ]
    assert best_match({"amends_ref": fv("HQ-01", "ai")}, leases) == ("a", REF)
    assert best_match({"amends_ref": fv("L-0002", "ai")}, leases) == ("b", REF)
    by_details = {"lessor": fv("Kivu Properties Ltd", "ai"), "location": fv("Kigali Heights, 4th floor", "ai")}
    assert best_match(by_details, leases) == ("a", DETAILS)
    assert best_match({"lessor": fv("Kivu Properties", "ai")}, leases) == (None, None)  # landlord alone isn't enough
    assert best_match({"lessor": fv("Other Ltd", "ai"), "location": fv("Kigali", "ai")}, leases) == (None, None)
    tie = [*leases, {"id": "d", "refs": set(), "lessor": "kivuproperties", "words": {"kigali", "annex"}}]
    assert best_match({"lessor": fv("Kivu Properties", "ai"), "location": fv("Kigali", "ai")}, tie) == (None, None)


def test_amendment_finds_a_new_lease_in_the_same_upload() -> None:
    import asyncio

    from komputy_workers.leases.intake import amend

    def row(i, action, fields, ref="", status="ready", lease_id=None):
        return SimpleNamespace(id=i, action=action, fields=fields, ref=ref, name="", status=status, lease_id=lease_id)

    hq = row(1, "create", {"lease_ref": fv("HQ-2027", "ai"), "lessor": fv("Kivu Properties", "ai"), "location": fv("Kigali Heights", "ai")}, ref="HQ-2027")
    shop = row(2, "create", {"lease_ref": fv("SHOP-7", "ai"), "lessor": fv("Nyarutarama Ltd", "ai")}, ref="SHOP-7")
    change = {"document_kind": fv("amendment", "ai"), "amends_ref": fv("HQ-2027", "ai")}
    items = amend.item_candidates([hq, shop, row(3, "amend", change), row(4, "create", {}, ref="X", status="error")])
    assert [c["id"] for c in items] == [1, 2]  # amendments and unreadable files are never targets
    assert amend.best_match(change, items) == (1, amend.REF)

    async def no_leases(conn, tenant_id):
        return []

    real = amend.candidates
    amend.candidates = no_leases
    try:
        target, issues, waits = asyncio.run(amend.resolve(None, "t", change, None, [hq, shop]))
        assert (target, waits) == (None, 1)
        assert issues[0]["code"] == "waits" and issues[0]["level"] == "warning" and "HQ-2027" in issues[0]["message"]
        target, issues, waits = asyncio.run(amend.resolve(None, "t", {"amends_ref": fv("NOPE", "ai")}, None, [hq, shop]))
        assert (target, waits) == (None, None) and issues[0]["level"] == "error"
        # a created item is a lease now: matching it again is the existing-lease path, not waiting
        assert amend.item_candidates([row(1, "create", hq.fields, ref="HQ-2027", status="created", lease_id="L1")]) == []
    finally:
        amend.candidates = real
    assert amend.with_issues("ready", [amend.waits_issue("HQ")]) == "needs_review"


def test_tool_schema_carries_amendment_fields() -> None:
    props = tool_schema()["input_schema"]["properties"]["leases"]["items"]["properties"]
    assert {"document_kind", "amends_ref", "change_kind", "effective_date", "new_rent", "new_end_date"} <= set(props)
