import { Injectable } from "@nestjs/common";
import { and, count, desc, eq, ne } from "drizzle-orm";
import { accessRequests, entitlements, invitations, tenantMemberships, tenants, users } from "@/db/schema";
import { TxService } from "@/core/db/tx";
import type { SessionUser } from "@/core/http/context";
import { ago } from "../workspaces/shared";
import { entitlementsFor, serviceCards } from "./entitlements.read";

const STATUS: Record<string, [string, string]> = { new: ["info", "Sent"], contacted: ["info", "Contacted"], negotiating: ["warning", "Negotiating"], won: ["positive", "Won ✓"], lost: ["neutral", "Closed"] };
const ALL = { ecl: "Expected Credit Loss", leases: "Lease Accounting", "credit-score": "Credit Score Modeling", ifrs17: "IFRS 17 Insurance Contracts" } as const;

/** Client entitlements are read-only (every change is a request to Komputy, CA4). Staff edits live in platform (N4). */
@Injectable()
export class EntitlementsService {
  constructor(private readonly tx: TxService) {}

  async list(u: SessionUser) {
    return this.tx.run(async (tx) => (await entitlementsFor(tx, [u.tenantId!])).get(u.tenantId!) ?? []);
  }

  async seats(u: SessionUser) {
    return this.tx.run(async (tx) => {
      const t = u.tenantId!;
      const [[{ n }], [{ i }], ents] = await Promise.all([
        tx.select({ n: count() }).from(tenantMemberships).where(eq(tenantMemberships.tenantId, t)),
        tx.select({ i: count() }).from(invitations).where(and(eq(invitations.tenantId, t), eq(invitations.status, "pending"))),
        tx.select({ limits: entitlements.limits }).from(entitlements).where(eq(entitlements.tenantId, t)),
      ]);
      const caps = ents.map((e) => (e.limits as Record<string, number> | null)?.seats).filter((x): x is number => typeof x === "number");
      return { used: n, invited: i, limit: caps.length ? Math.max(...caps) : null };
    });
  }

  /** CA4 page: cards, services not enabled, request history, account manager. */
  async services(u: SessionUser) {
    return this.tx.run(async (tx) => {
      const tenantId = u.tenantId!;
      const cards = await serviceCards(tx, tenantId);
      const ents = (await entitlementsFor(tx, [tenantId])).get(tenantId) ?? [];
      const on = new Set(ents.filter((e) => !["coming-soon", "locked"].includes(e.state)).map((e) => e.service));
      const rows = await tx.select().from(accessRequests).where(and(eq(accessRequests.tenantId, tenantId), eq(accessRequests.scope, "platform"))).orderBy(desc(accessRequests.createdAt)).limit(20);
      const [t] = await tx.select({ am: tenants.accountManagerId }).from(tenants).where(eq(tenants.id, tenantId));
      const [am] = t?.am ? await tx.select({ name: users.name, email: users.email }).from(users).where(eq(users.id, t.am)) : [];
      return {
        cards, notEnabled: (Object.keys(ALL) as (keyof typeof ALL)[]).filter((k) => !on.has(k)).map((k) => ALL[k]),
        history: rows.map((r) => { const det = r.details as Record<string, string>; return [det.title ?? `${det.type ?? r.kind}: ${r.service ?? ""}`, ...(STATUS[r.status] ?? ["neutral", r.status]), ago(r.createdAt)] as [string, string, string, string]; }),
        accountManager: am ? { name: am.name, email: am.email } : null,
        waitlist: [...new Set((await tx.select({ s: accessRequests.service }).from(accessRequests).where(and(eq(accessRequests.tenantId, tenantId), eq(accessRequests.kind, "waitlist"), ne(accessRequests.status, "lost")))).map((r) => r.s).filter((x): x is string => Boolean(x)))],
      };
    });
  }
}
