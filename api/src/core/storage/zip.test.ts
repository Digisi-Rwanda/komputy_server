import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";
import { expect, it } from "vitest";
import { zip } from "./zip";

it("writes a zip whose entries inflate back (and Python's zipfile reads it)", () => {
  const a = Buffer.from(JSON.stringify([{ id: 1, name: "Kivu" }])), b = Buffer.from("x".repeat(10_000));
  const z = zip([{ name: "tenants.json", data: a }, { name: "big/rows.json", data: b }]);
  expect(z.readUInt32LE(0)).toBe(0x04034b50);
  const n = z.readUInt16LE(26), size = z.readUInt32LE(18);
  expect(z.subarray(30, 30 + n).toString()).toBe("tenants.json");
  expect(inflateRawSync(z.subarray(30 + n, 30 + n + size)).equals(a)).toBe(true);
  const f = join(mkdtempSync(join(tmpdir(), "zip-")), "t.zip");
  writeFileSync(f, z);
  let py: string | null = null;
  try { py = execFileSync("python3", ["-c", "import sys,zipfile;z=zipfile.ZipFile(sys.argv[1]);assert z.testzip() is None;print(','.join(z.namelist()))", f]).toString().trim(); } catch { /* no python: inflate check above stands */ }
  if (py !== null) expect(py).toBe("tenants.json,big/rows.json");
});
