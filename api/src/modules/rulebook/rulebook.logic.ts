/** The IFRS rulebook as a list of versions: which one is in force on a date, and what's coming. Pure; tested. */
export type RuleRow = { key: string; version: number; status: string; change: string; effectiveFrom: string };

const later = (a: RuleRow, b: RuleRow) => a.effectiveFrom > b.effectiveFrom || (a.effectiveFrom === b.effectiveFrom && a.version > b.version);

/** Per key, the approved version in force on `on` (YYYY-MM-DD); a withdrawal in force removes the key. */
export function inForce<R extends RuleRow>(rows: R[], on: string): R[] {
  const best = new Map<string, R>();
  for (const r of rows) {
    if (r.status !== "approved" || r.effectiveFrom > on) continue;
    const b = best.get(r.key);
    if (!b || later(r, b)) best.set(r.key, r);
  }
  return [...best.values()].filter((r) => r.change !== "withdraw").sort((a, b) => a.key.localeCompare(b.key));
}

/** Approved versions that take effect after `on`, soonest first. */
export const upcoming = <R extends RuleRow>(rows: R[], on: string): R[] =>
  rows.filter((r) => r.status === "approved" && r.effectiveFrom > on).sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom) || a.key.localeCompare(b.key));

/** Why a draft can't be approved as it stands, or null. */
export function approveProblem(rows: RuleRow[], draft: RuleRow): string | null {
  if (draft.status !== "draft") return "Only a draft can be approved.";
  const approved = rows.filter((r) => r.key === draft.key && r.status === "approved");
  if (draft.change !== "new" && !approved.length) return "There's no approved provision with this key to amend or withdraw. Make it a new provision.";
  if (draft.change === "new" && approved.length) return "This provision already exists. Approve it as an amendment.";
  return null;
}

export const KEY_RE = /^[a-z][a-z0-9_]{2,63}$/;
