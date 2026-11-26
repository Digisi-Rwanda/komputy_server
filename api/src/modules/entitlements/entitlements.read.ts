// Entitlements in the shape the UI uses (types/domain Entitlement), shared by auth/session, workspaces and admin cards.
import { and, eq, inArray, sql } from "drizzle-orm";
import { entitlements, usageCounters } from "@/db/schema";
import type { Tx } from "@/core/db/db";
import type { Entitlement, ServiceState } from "@/domain/entitlements";

/** Usage keys N2/N3 increment: ECL runs per calendar month, leases currently active (period "all"). */
export const USAGE = { ecl: { metric: "runs", period: () => new Date().toISOString().slice(0, 7) }, leases: { metric: "active_leases", period: () => "all" } } as const;

export async function entitlementsFor(tx: Tx, tenantIds: string[]) {
  const map = new Map<string, Entitlement[]>();
  if (!tenantIds.length) return map;
  const [rows, usage] = await Promise.all([
    tx.select().from(entitlements).where(inArray(entitlements.tenantId, tenantIds)),
    tx.select().from(usageCounters).where(and(inArray(usageCounters.tenantId, tenantIds), inArray(usageCounters.period, [USAGE.ecl.period(), "all"]))),
  ]);
  const used = (t: string, svc: "ecl" | "leases") => usage.find((u) => u.tenantId === t && u.service === svc && u.metric === USAGE[svc].metric && u.period === USAGE[svc].period())?.count ?? 0;
  for (const r of rows) {
    const lim = r.limits as Record<string, number>;
    const limit = r.service === "ecl" ? lim.runs_month : lim.active_leases;
    map.set(r.tenantId, [...(map.get(r.tenantId) ?? []), {
      service: r.service as Entitlement["service"], state: r.state as ServiceState,
      trialEndsAt: r.trialEndsAt?.toISOString().slice(0, 10),
      quota: limit && (r.service === "ecl" || r.service === "leases") ? { used: used(r.tenantId, r.service), limit, unit: r.service === "ecl" ? "runs / month" : "leases" } : undefined,
    }]);
  }
  return map;
}

export async function usageOf(tx: Tx, tenantId: string, service: "ecl" | "leases") {
  const [u] = await tx.select({ n: usageCounters.count }).from(usageCounters)
    .where(and(eq(usageCounters.tenantId, tenantId), eq(usageCounters.service, service), eq(usageCounters.metric, USAGE[service].metric), eq(usageCounters.period, USAGE[service].period())));
  return u?.n ?? 0;
}

const NAME = { ecl: "Expected Credit Loss (IFRS 9)", leases: "Lease Accounting (IFRS 16)" } as const;
const TONE: Record<string, string> = { active: "positive", trial: "warning", suspended: "negative", expired: "neutral", "trial-expired": "neutral", requested: "info" };
const d = (x: Date | null) => (x ? x.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }) : "Not set");
const days = (n: number) => `${n} day${n === 1 ? "" : "s"}`;

/** CA4/CA1 entitlement cards (original dal/workspace-admin serviceCards), with usage from usage_counters. */
export async function serviceCards(tx: Tx, tenantId: string) {
  const rows = await tx.select().from(entitlements).where(and(eq(entitlements.tenantId, tenantId), inArray(entitlements.service, ["ecl", "leases"])));
  const out = [];
  for (const e of rows) {
    const lim = e.limits as Record<string, number>, svc = e.service as "ecl" | "leases";
    const left = e.trialEndsAt ? Math.ceil((e.trialEndsAt.getTime() - Date.now()) / 864e5) : null;
    const used = await usageOf(tx, tenantId, svc);
    out.push({
      id: svc, name: NAME[svc], state: e.state === "trial" ? "Trial" : e.state[0].toUpperCase() + e.state.slice(1), tone: TONE[e.state] ?? "neutral",
      dates: e.state === "trial" ? `Trial ends ${d(e.trialEndsAt)}${left !== null ? ` (${days(Math.max(0, left))} left)` : ""}` : `Contract ${d(e.startsAt)} to ${d(e.endsAt)}${e.contractRef ? ` · Ref ${e.contractRef}` : ""}`,
      meters: (svc === "ecl" ? [["Runs this month", used, lim.runs_month ?? 0], ["Loans per run limit", lim.loans_run ?? 0, 0]] : [["Active leases", used, lim.active_leases ?? 0], ["Entities", Math.min(1, lim.entities ?? 0), lim.entities ?? 0]]) as [string, number, number][],
      watermark: e.watermark, clientMessage: e.clientMessage ?? null,
    });
  }
  return out;
}

/** Upsert-increment a usage counter inside the caller's tx (ECL run created, lease activated/deactivated). */
export async function bumpUsage(tx: Tx, tenantId: string, service: "ecl" | "leases", by = 1) {
  const key = { tenantId, service, metric: USAGE[service].metric, period: USAGE[service].period() };
  await tx.insert(usageCounters).values({ ...key, count: Math.max(0, by) })
    .onConflictDoUpdate({ target: [usageCounters.tenantId, usageCounters.service, usageCounters.metric, usageCounters.period], set: { count: sql`greatest(0, ${usageCounters.count} + ${by})`, updatedAt: new Date() } });
}
