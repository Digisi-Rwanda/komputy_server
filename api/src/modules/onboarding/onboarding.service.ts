import { Injectable } from "@nestjs/common";
import { and, eq, ne, sql } from "drizzle-orm";
import { invitations, tenantMemberships, tenants } from "@/db/schema";
import type { Tx } from "@/core/db/db";
import { TxService } from "@/core/db/tx";
import type { SessionUser } from "@/core/http/context";
import type { MeDto, SaveDto } from "./onboarding.dto";

type Personal = { welcomed: boolean; tourStep: number | null; sampleRun: "none" | "running" | "done"; collapsed: string[] };
const PERSONAL: Personal = { welcomed: false, tourStep: null, sampleRun: "none", collapsed: [] };
export const readMeta = (raw: string | null): Record<string, unknown> => { try { return raw ? JSON.parse(raw) : {}; } catch { return {}; } };

/**
 * O1-O4. Workspace checklist (done/dismissed, shared, original tenants.metadata.onboarding) + per-person state
 * (welcome seen, tour step, sample run, collapsed groups) under metadata.onboardingUsers[userId].
 */
@Injectable()
export class OnboardingService {
  constructor(private readonly tx: TxService) {}

  private async locked(tx: Tx, tenantId: string) {
    const [t] = await tx.select({ meta: tenants.metadata, legal: tenants.legalName, country: tenants.country }).from(tenants).where(eq(tenants.id, tenantId)).for("update");
    return { t, meta: readMeta(t?.meta ?? null) };
  }

  async get(u: SessionUser) {
    return this.tx.run(async (tx) => {
      const tenantId = u.tenantId!;
      const [[t], [others], [invited]] = await Promise.all([
        tx.select({ meta: tenants.metadata, legal: tenants.legalName, country: tenants.country }).from(tenants).where(eq(tenants.id, tenantId)),
        tx.select({ n: sql<number>`count(*)::int` }).from(tenantMemberships).where(and(eq(tenantMemberships.tenantId, tenantId), ne(tenantMemberships.workspaceRole, "owner"))),
        tx.select({ id: invitations.id }).from(invitations).where(eq(invitations.tenantId, tenantId)).limit(1),
      ]);
      const meta = readMeta(t?.meta ?? null);
      const saved = (meta.onboarding ?? {}) as { done?: string[]; dismissed?: boolean };
      const auto = ["verify-email", ...(t?.legal && t.country ? ["profile"] : []), ...((others?.n ?? 0) > 0 || invited ? ["invite"] : []), ...(u.mfa ? ["mfa"] : [])];
      const me = ((meta.onboardingUsers ?? {}) as Record<string, Partial<Personal>>)[u.id] ?? {};
      return { done: [...new Set([...auto, ...(saved.done ?? [])])], dismissed: Boolean(saved.dismissed), ...PERSONAL, ...me };
    });
  }

  /** O2: tick/untick a step or hide the checklist for the whole workspace. Any member can (guidance, not policy). */
  async save(u: SessionUser, b: SaveDto) {
    await this.tx.run(async (tx) => {
      const { meta } = await this.locked(tx, u.tenantId!);
      const cur = (meta.onboarding ?? { done: [], dismissed: false }) as { done: string[]; dismissed: boolean };
      const done = new Set(cur.done);
      if (b.task && b.done !== undefined) { if (b.done) done.add(b.task); else done.delete(b.task); }
      meta.onboarding = { done: [...done], dismissed: b.dismissed ?? cur.dismissed };
      await tx.update(tenants).set({ metadata: JSON.stringify(meta) }).where(eq(tenants.id, u.tenantId!));
    });
    return this.get(u);
  }

  /** O1/O3/O4 personal state: welcome modal seen, tour step, sample run state, collapsed groups. */
  async saveMe(u: SessionUser, b: MeDto) {
    await this.tx.run(async (tx) => {
      const { meta } = await this.locked(tx, u.tenantId!);
      const all = (meta.onboardingUsers ?? {}) as Record<string, Partial<Personal>>;
      all[u.id] = { ...PERSONAL, ...all[u.id], ...b };
      meta.onboardingUsers = all;
      await tx.update(tenants).set({ metadata: JSON.stringify(meta) }).where(eq(tenants.id, u.tenantId!));
    });
    return this.get(u);
  }
}
