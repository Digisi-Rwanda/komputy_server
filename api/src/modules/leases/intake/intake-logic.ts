// Pure intake rules (unit tested): item serialization, counts, user edits, approval gate.
import { leaseImportRows } from "@/db/schema";
import { leaseInvalid } from "../common";
import { ARRAY_KEYS, FIELDS } from "./fields";

type Row = typeof leaseImportRows.$inferSelect;
export type FieldValue = { value: string | null; source: "sheet" | "ai" | "form" | "user"; page?: number; quote?: string; confidence?: "high" | "medium" | "low"; note?: string };
export type Issue = { field: string; level: "error" | "warning"; message: string };
type Arrays = Record<keyof typeof ARRAY_KEYS, Record<string, FieldValue>[]>;
export type Item = { id: string; ref: string; name: string; status: string; documentId: string | null; fileName: string | null; fields: Record<string, FieldValue>; arrays: Arrays; issues: Issue[]; leaseId: string | null; message?: string; model?: string; tokens?: number; cost?: number };

const SCALARS = new Set(FIELDS.map((f) => f.key));
const emptyArrays = (): Arrays => ({ payments: [], options: [], components: [] });

export function serItem(r: Row): Item {
  return {
    id: String(r.id), ref: r.ref, name: r.name, status: r.status ?? "extracting", documentId: r.documentId, fileName: r.fileName,
    fields: (r.fields as Record<string, FieldValue>) ?? {}, arrays: { ...emptyArrays(), ...((r.arrays as Partial<Arrays>) ?? {}) },
    issues: (r.issues as Issue[]) ?? [], leaseId: r.leaseId, ...(r.message && { message: r.message }),
    ...(r.model && { model: r.model, tokens: r.tokens ?? 0, cost: Number(r.cost ?? 0) }),
  };
}

export function counts(items: { status: string | null }[]) {
  const c = { ready: 0, needs_review: 0, error: 0, approved: 0, created: 0 };
  for (const i of items) if (i.status && i.status in c) c[i.status as keyof typeof c]++;
  return c;
}

const user = (v: string | null): FieldValue => ({ value: v == null || v.trim() === "" ? null : v.trim(), source: "user" });

/** User edits: a sent field becomes source "user" (sending it unchanged confirms it). Arrays are replaced whole; a cell
 *  sent unchanged keeps its evidence unless it was low confidence (then the send confirms it). */
export function applyPatch(it: Item, body: { fields?: Record<string, string | null>; arrays?: Partial<Record<keyof typeof ARRAY_KEYS, Record<string, string | null>[]>> }) {
  const fields = { ...it.fields };
  for (const [k, v] of Object.entries(body.fields ?? {})) {
    if (!SCALARS.has(k)) throw leaseInvalid(`Unknown field ${k}.`, k);
    fields[k] = user(v);
  }
  const arrays = { ...it.arrays };
  for (const [name, rows] of Object.entries(body.arrays ?? {}) as [keyof typeof ARRAY_KEYS, Record<string, string | null>[]][]) {
    if (!(name in ARRAY_KEYS)) throw leaseInvalid(`Unknown list ${name}.`);
    const allowed = new Set<string>(ARRAY_KEYS[name]);
    arrays[name] = rows.map((row, i) => {
      const old = it.arrays[name]?.[i] ?? {};
      const out: Record<string, FieldValue> = {};
      for (const [k, v] of Object.entries(row)) {
        if (!allowed.has(k)) throw leaseInvalid(`Unknown ${name} column ${k}.`);
        out[k] = old[k] && old[k].value === (v?.trim() || null) && old[k].confidence !== "low" ? old[k] : user(v);
      }
      return out;
    });
  }
  return { fields, arrays };
}

/** Why an item can't be approved yet, or null. */
export function approveBlock(it: Item): string | null {
  if (it.status === "created") return "This lease was already created.";
  if (it.status === "extracting") return "Still reading this file.";
  if (it.status === "error" && it.message) return it.message;
  const errs = it.issues.filter((i) => i.level === "error");
  if (errs.length) return `Fix ${errs.length} error${errs.length > 1 ? "s" : ""} first: ${errs[0].message}`;
  const all = [...Object.entries(it.fields), ...Object.entries(it.arrays).flatMap(([n, rows]) => rows.flatMap((r, i) => Object.entries(r).map(([k, v]) => [`${n}[${i}].${k}`, v] as const)))];
  const low = all.filter(([, v]) => v.confidence === "low" && v.source !== "user").map(([k]) => k);
  if (low.length) return `Confirm the low-confidence field${low.length > 1 ? "s" : ""} first: ${low.slice(0, 5).join(", ")}.`;
  return null;
}

/** Which AI providers the deployment has keys for (qwen/llama run on Cloudflare Workers AI, sonnet/opus on Anthropic). */
export const providers = (env: { CF_ACCOUNT_ID?: string; CF_AI_TOKEN?: string; ANTHROPIC_API_KEY?: string }) => ({ cloudflare: !!(env.CF_ACCOUNT_ID && env.CF_AI_TOKEN), anthropic: !!env.ANTHROPIC_API_KEY });
