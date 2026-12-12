// Pure intake rules (unit tested): item serialization, counts, user edits, approval gate.
import { leaseImportRows } from "@/db/schema";
import { leaseInvalid } from "../common";
import { AMEND_FIELDS, ARRAY_KEYS, CHANGES, FIELDS } from "./fields";

type Row = typeof leaseImportRows.$inferSelect;
export type FieldValue = { value: string | null; source: "sheet" | "ai" | "form" | "user"; page?: number; quote?: string; confidence?: "high" | "medium" | "low"; note?: string };
export type Issue = { field: string; level: "error" | "warning"; message: string; code?: string };
type Arrays = Record<keyof typeof ARRAY_KEYS, Record<string, FieldValue>[]>;
export type Item = { id: string; ref: string; name: string; status: string; action: "create" | "amend"; documentId: string | null; fileName: string | null; fields: Record<string, FieldValue>; arrays: Arrays; issues: Issue[]; leaseId: string | null; waitsFor: string | null; message?: string; model?: string; tokens?: number; cost?: number };

const SCALARS = new Set([...FIELDS, ...AMEND_FIELDS].map((f) => f.key));
const emptyArrays = (): Arrays => ({ payments: [], options: [], components: [] });

export function serItem(r: Row): Item {
  return {
    id: String(r.id), ref: r.ref, name: r.name, status: r.status ?? "extracting", action: r.action === "amend" ? "amend" : "create", documentId: r.documentId, fileName: r.fileName,
    fields: (r.fields as Record<string, FieldValue>) ?? {}, arrays: { ...emptyArrays(), ...((r.arrays as Partial<Arrays>) ?? {}) },
    issues: (r.issues as Issue[]) ?? [], leaseId: r.leaseId, waitsFor: r.waitsFor == null ? null : String(r.waitsFor), ...(r.message && { message: r.message }),
    ...(r.model && { model: r.model, tokens: r.tokens ?? 0, cost: Number(r.cost ?? 0) }),
  };
}

export function counts(items: { status: string | null }[]) {
  const c = { ready: 0, needs_review: 0, error: 0, approved: 0, created: 0, waiting: 0 };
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
  if (it.status === "waiting") return "This change waits for its lease to be approved.";
  if (it.status === "error" && it.message) return it.message;
  const errs = it.issues.filter((i) => i.level === "error");
  if (errs.length) return `Fix ${errs.length} error${errs.length > 1 ? "s" : ""} first: ${errs[0].message}`;
  return null;
}

/** "12.5" (percent) -> "0.125", exactly: no binary floating point between the document and the engine. */
export function pctRatio(pct: string): string {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(pct.trim());
  if (!m) throw leaseInvalid("Space given up must be a number of percent.", "space_reduction_pct");
  const digits = (m[1] + (m[2] ?? "")).replace(/^0+(?=\d)/, ""), scale = (m[2]?.length ?? 0) + 2;
  const padded = digits.padStart(scale + 1, "0"), int = padded.slice(0, padded.length - scale), frac = padded.slice(padded.length - scale).replace(/0+$/, "");
  return frac ? `${int}.${frac}` : int;
}

/** An amendment item -> the lease event the register records (EventIn): what the engine needs for that kind of change. */
export function eventOf(it: Item, rev: number) {
  const v = (k: string) => it.fields[k]?.value?.trim() ?? "";
  const kind = v("change_kind") as (typeof CHANGES)[number];
  if (!CHANGES.includes(kind)) throw leaseInvalid("Choose the type of change.", "change_kind");
  const rent = v("new_rent"), end = v("new_end_date"), cut = v("space_reduction_pct"), penalty = v("termination_penalty");
  return {
    rev, event: kind, effectiveDate: v("effective_date"),
    reason: (v("change_summary") || `Per ${it.fileName ?? "the uploaded amendment"}`).slice(0, 2000),
    ...(kind !== "termination" && rent && { newAmount: rent }),
    ...((kind === "term" || kind === "modification") && end && { newEndDate: end }),
    ...(kind === "modification" && cut && { scopeDecrease: pctRatio(cut) }),
    ...(kind === "termination" && penalty && { terminationPenalty: penalty }),
  };
}

/** Which AI providers the deployment has keys for (qwen/llama run on Cloudflare Workers AI, sonnet/opus on Anthropic). */
export const providers = (env: { CF_ACCOUNT_ID?: string; CF_AI_TOKEN?: string; ANTHROPIC_API_KEY?: string }) => ({ cloudflare: !!(env.CF_ACCOUNT_ID && env.CF_AI_TOKEN), anthropic: !!env.ANTHROPIC_API_KEY });
