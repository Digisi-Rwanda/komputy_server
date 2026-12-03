"""Golden: synthetic contracts through the real Claude extraction (only with ANTHROPIC_API_KEY). Field accuracy >= 98%
and no wrong value marked high confidence (LEASE_INTAKE_PLAN.md 2.3)."""

import json
import os
from pathlib import Path

import pytest

from komputy_workers.leases.intake.checks import check, to_money
from komputy_workers.leases.intake.documents import pages
from komputy_workers.leases.intake.extract import extract
from tests.golden.leases_intake.generate import write

pytestmark = [pytest.mark.golden, pytest.mark.skipif(not os.environ.get("ANTHROPIC_API_KEY"), reason="needs ANTHROPIC_API_KEY")]
EXPECTED = json.loads((Path(__file__).parent / "expected.json").read_text())


def same(got: str | None, want: str) -> bool:
    """Equal values; numbers compare as numbers ("4500000.00" == "4500000"), payment lines cell by cell."""
    if "|" in want:
        return all(same(g or None, w) if w else not g for g, w in zip((got or "").split("|"), want.split("|"), strict=False))
    if got == want:
        return True
    a, b = to_money(got or ""), to_money(want)
    return a is not None and b is not None and want.replace(".", "").isdigit() and a == b


async def test_contract_extraction_accuracy(tmp_path: Path) -> None:
    right = total = 0
    confident_wrong = []
    for path in write(tmp_path):
        exp = EXPECTED[path.name]
        raw = path.read_bytes()
        text = pages(path.name, raw)
        res = await extract(path.name, raw, text, os.environ.get("INTAKE_MODEL", "opus"))
        assert len(res["leases"]) == 1, path.name
        fields, arrays = res["leases"][0]
        check(fields, arrays, "\n".join(text))
        got = [(k, (fields.get(k) or {}), v) for k, v in exp["fields"].items()]
        pays = arrays["payments"]
        got += [(f"payments[{i}]", {"value": "|".join((p.get(c) or {}).get("value") or "" for c in ("from", "to", "amount")), "confidence": (p.get("amount") or {}).get("confidence")}, "|".join(e))
                for i, (p, e) in enumerate(zip(pays, exp["payments"], strict=False))]
        total += len(exp["fields"]) + len(exp["payments"])
        for k, f, want in got:
            if same(f.get("value"), want):
                right += 1
            elif f.get("confidence") == "high":
                confident_wrong.append(f"{path.name}:{k} got {f.get('value')!r} want {want!r}")
        assert sorted(o["kind"]["value"] for o in arrays["options"]) == sorted(o[0] for o in exp["options"]), path.name
    assert right / total >= 0.98, f"accuracy {right}/{total}"
    assert not confident_wrong, confident_wrong
