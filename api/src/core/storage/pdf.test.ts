import { expect, it } from "vitest";
import { textPdf } from "./pdf";

it("writes a PDF whose xref offsets point at each object", () => {
  const pdf = textPdf([{ text: "Close checklist (2026-10)", bold: true }, ...Array.from({ length: 70 }, (_, i) => ({ text: `Step ${i} done \u2013 é` }))]);
  const s = pdf.toString("latin1");
  expect(s.startsWith("%PDF-1.4")).toBe(true);
  expect(s).toContain("/Count 2"); // 71 lines → 2 pages
  const xref = Number(/startxref\n(\d+)/.exec(s)![1]);
  expect(s.slice(xref, xref + 4)).toBe("xref");
  const offs = [...s.slice(xref).matchAll(/^(\d{10}) 00000 n $/gm)].map((m) => Number(m[1]));
  offs.forEach((o, i) => expect(s.slice(o, o + `${i + 1} 0 obj`.length)).toBe(`${i + 1} 0 obj`));
  expect(s).toContain("(Close checklist \\(2026-10\\)) Tj");
});
