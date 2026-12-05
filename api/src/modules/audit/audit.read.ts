import { and, count, desc, eq, gte, lt, notInArray, or } from "drizzle-orm";
import { auditLogs, staff, users } from "@/db/schema";
import type { Tx } from "@/core/db/db";
import { codesInText, initials } from "../workspaces/shared";

const SERVICE: Record<string, string> = { member: "Workspace", workspace: "Workspace", security: "Workspace", account: "Workspace", request: "Workspace", access: "Workspace", services: "Workspace", trial: "Workspace", support: "Platform", platform: "Platform", run: "ECL", ecl: "ECL", lease: "Leases", leases: "Leases" };
const human = (e: string) => e.replace(/^platform\./, "").replace(/^(ecl|leases)\./, "").replace(/[._]/g, " ").replace(/^\w/, (c) => c.toUpperCase());
// Internal bookkeeping rows never shown in the workspace log.
const HIDDEN = new Set(["digest.sent", "trial.reminder_sent", "auth.sign_in_failed"]);

export type AuditFilter = { limit: number; before?: string; service?: string; actor?: string; q?: string; from?: string; to?: string };
export interface AuditRow { id: string; at: string; actor: string; initials: string; action: string; object: string; service: string; staff: boolean; actorId: string | null; requestId: string | null; ip: string | null; userAgent: string | null; before: unknown; after: unknown }

/** CA8 / Activity: newest events for a workspace, both services (original dal/audit listAudit). Cursor = last row id. */
export async function listAudit(tx: Tx, tenantId: string, f: AuditFilter) {
  let cursor = undefined;
  if (f.before) {
    const [c] = await tx.select({ at: auditLogs.createdAt, id: auditLogs.id }).from(auditLogs).where(and(eq(auditLogs.id, f.before), eq(auditLogs.tenantId, tenantId)));
    if (c) cursor = or(lt(auditLogs.createdAt, c.at), and(eq(auditLogs.createdAt, c.at), lt(auditLogs.id, c.id)));
  }
  // shortcut: service/actor/q filter in memory over the newest 1,000 rows; add columns + indexes if logs outgrow that.
  const filtered = Boolean(f.service || f.actor || f.q);
  const rows = await tx.select({ a: auditLogs, name: users.name, staff: staff.role }).from(auditLogs)
    .leftJoin(users, eq(users.id, auditLogs.actorId)).leftJoin(staff, eq(staff.userId, auditLogs.actorId))
    .where(and(eq(auditLogs.tenantId, tenantId), cursor, ...range(f))).orderBy(desc(auditLogs.createdAt), desc(auditLogs.id)).limit(filtered ? 1000 : f.limit + 20);
  const out: AuditRow[] = [];
  for (const { a, name, staff: st } of rows) {
    if (HIDDEN.has(a.action)) continue;
    const det = (a.details ?? {}) as { after?: Record<string, unknown>; before?: Record<string, unknown>; object?: unknown; service?: unknown; requestId?: unknown };
    const d = { ...(det.after && typeof det.after === "object" ? det.after : {}), ...det } as Record<string, unknown>;
    const actor = name ?? "System";
    const raw = d.object ?? d.email ?? d.emails ?? d.detail ?? (typeof d.service === "string" ? d.service : undefined) ?? a.resourceId ?? "None";
    const object = codesInText(String(Array.isArray(raw) ? raw.join(", ") : raw));
    const row: AuditRow = {
      id: a.id, at: a.createdAt.toISOString(), actor: st ? `${actor} (Komputy)` : actor, initials: name ? initials(name) : "SY",
      action: /[A-Z ]/.test(a.action) ? a.action : human(a.action), object: object.length > 60 ? `${object.slice(0, 57)}…` : object,
      service: String(typeof d.service === "string" && ["ECL", "Leases", "Workspace", "Platform"].includes(d.service) ? d.service : SERVICE[a.action.split(".")[0]] ?? "Workspace"), staff: Boolean(st),
      actorId: a.actorId, requestId: typeof det.requestId === "string" ? det.requestId : null, ip: maskIp(a.ipAddressHash, a.ipAddress), userAgent: a.userAgent ?? null,
      before: det.before ?? null, after: det.after ?? null,
    };
    if (f.service && row.service.toLowerCase() !== f.service.toLowerCase()) continue;
    if (f.actor && !row.actor.toLowerCase().includes(f.actor.toLowerCase())) continue;
    if (f.q && !`${row.action} ${row.object} ${row.actor}`.toLowerCase().includes(f.q.toLowerCase())) continue;
    out.push(row);
    if (out.length > f.limit) break;
  }
  const items = out.slice(0, f.limit);
  // shortcut: total ignores service/actor/q filters (those run in memory), add SQL filters with the columns above.
  const [{ n }] = await tx.select({ n: count() }).from(auditLogs).where(and(eq(auditLogs.tenantId, tenantId), notInArray(auditLogs.action, [...HIDDEN]), ...range(f)));
  return { items, nextCursor: out.length > f.limit ? items[items.length - 1].id : null, total: n };
}

/** from/to are inclusive ISO dates (UTC days). */
const range = (f: AuditFilter) => [f.from ? gte(auditLogs.createdAt, new Date(`${f.from}T00:00:00Z`)) : undefined, f.to ? lt(auditLogs.createdAt, new Date(Date.parse(`${f.to}T00:00:00Z`) + 864e5)) : undefined];

/** Never return a raw IP: prefer the stored hash, else a masked address. */
const maskIp = (h: string | null, ip: string | null) => (h ? `${h.slice(0, 4)}…${h.slice(-3)}` : ip ? ip.replace(/[\d a-f]+$/i, "x") : null);

const cell = (v: string) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
export const toCsv = (rows: AuditRow[]) => ["Time,Actor,Action,Object,Service", ...rows.map((r) => [r.at, r.actor, r.action, r.object, r.service].map(cell).join(","))].join("\n");
