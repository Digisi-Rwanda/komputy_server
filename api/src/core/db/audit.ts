import { createHash } from "node:crypto";
import { Injectable } from "@nestjs/common";
import { ClsService } from "nestjs-cls";
import { asc, desc, gt, isNotNull, sql } from "drizzle-orm";
import { auditLogs } from "@/db/schema";
import type { RequestStore } from "../http/context";
import { newId } from "./ids";
import type { Db, Tx } from "./db";

export const GENESIS = "0".repeat(64);

/** Stable JSON: sorted keys at every depth, so jsonb key reordering can't break a hash. */
export function canonical(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v ?? null);
  if (v instanceof Date) return JSON.stringify(v.toISOString());
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).sort().filter((k) => o[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(",")}}`;
}

type Hashed = { id: string; tenantId: string | null; actorId: string | null; action: string; resourceType: string; resourceId: string | null; details: unknown; createdAt: Date };
export const linkHash = (prev: string, seq: number, r: Hashed) =>
  createHash("sha256").update(prev).update(canonical({ ...r, createdAt: r.createdAt.getTime(), seq })).digest("hex");

export type AuditEntry = { action: string; entity: string; entityId?: string | null; before?: unknown; after?: unknown; reason?: string; tenantId?: string | null };

@Injectable()
export class AuditService {
  constructor(private readonly cls: ClsService<RequestStore>) {}

  /** Appends a hash-chained row in the caller's tx (rolls back with it). Call it last: the chain lock is held until commit. */
  async record(tx: Tx, e: AuditEntry) {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('audit_logs_chain'))`);
    const [last] = await tx.select({ seq: auditLogs.chainSeq, hash: auditLogs.chainHash }).from(auditLogs)
      .where(isNotNull(auditLogs.chainSeq)).orderBy(desc(auditLogs.chainSeq)).limit(1);
    const on = this.cls.isActive();
    const user = on ? this.cls.get("user") : null;
    const row: Hashed = {
      id: newId(), tenantId: e.tenantId !== undefined ? e.tenantId : (user?.tenantId ?? (on ? this.cls.get("tenantId") : null) ?? null),
      actorId: user?.act ?? user?.id ?? null, action: e.action, resourceType: e.entity, resourceId: e.entityId ?? null,
      details: { before: e.before, after: e.after, reason: e.reason, ...(user?.act && { onBehalfOf: user.id }), ...(on && { requestId: this.cls.get("requestId") || undefined }) },
      createdAt: new Date(),
    };
    const prev = last?.hash ?? GENESIS, seq = (last?.seq ?? 0) + 1;
    await tx.insert(auditLogs).values({
      ...row, ipAddress: on ? this.cls.get("ip") || null : null, userAgent: on ? this.cls.get("ua") || null : null,
      chainSeq: seq, chainPrev: prev, chainHash: linkHash(prev, seq, row),
    } as typeof auditLogs.$inferInsert);
  }

  /** Walks the chain from `fromSeq`; returns the first broken seq or null (cron audit.verify, admin verify button). */
  async verify(db: Db | Tx, fromSeq = 0): Promise<number | null> {
    let prev = GENESIS, after = fromSeq;
    if (fromSeq > 0) {
      const [r] = await db.select({ hash: auditLogs.chainHash }).from(auditLogs).where(sql`${auditLogs.chainSeq} = ${fromSeq}`);
      prev = r?.hash ?? GENESIS;
    }
    for (;;) {
      const rows = await db.select().from(auditLogs).where(gt(auditLogs.chainSeq, after)).orderBy(asc(auditLogs.chainSeq)).limit(1000);
      if (!rows.length) return null;
      for (const r of rows) {
        const h = linkHash(prev, r.chainSeq!, { id: r.id, tenantId: r.tenantId ?? null, actorId: r.actorId ?? null, action: r.action, resourceType: r.resourceType ?? "", resourceId: r.resourceId ?? null, details: r.details, createdAt: new Date(r.createdAt) });
        if (r.chainPrev !== prev || r.chainHash !== h) return r.chainSeq!;
        prev = h; after = r.chainSeq!;
      }
    }
  }
}
