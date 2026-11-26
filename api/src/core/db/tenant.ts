import { and, eq, type SQL } from "drizzle-orm";
import type { PgColumn, PgTable } from "drizzle-orm/pg-core";
import { AppError } from "../http/errors";
import type { Tx } from "./db";

type TenantTable = PgTable & { tenantId: PgColumn };

/**
 * Every tenant-table query goes through this: the tenant filter cannot be forgotten (RLS is the second line).
 *   const runs = tenantScoped(tx, eclRuns, tenantId);
 *   await runs.select(eq(eclRuns.status, "draft")).orderBy(desc(eclRuns.createdAt)).limit(20);
 *   await runs.insert({ id: newId(), name });            // tenantId filled in
 *   await runs.update({ name }, eq(eclRuns.id, id)).returning();
 */
export function tenantScoped<T extends TenantTable>(tx: Tx, table: T, tenantId: string | null | undefined) {
  if (!tenantId) throw new AppError(403, "no_workspace", "Select a workspace first.");
  const where = (w?: SQL) => and(eq(table.tenantId, tenantId), w)!;
  // casts: drizzle's builders don't narrow on a generic table; callers still get typed rows via $inferSelect.
  const t = table as PgTable;
  return {
    where,
    select: (w?: SQL) => tx.select().from(t).where(where(w)).$dynamic() as unknown as SelectOf<T>,
    insert: (v: Omit<T["$inferInsert"], "tenantId"> | Omit<T["$inferInsert"], "tenantId">[]) =>
      tx.insert(table).values((Array.isArray(v) ? v : [v]).map((r) => ({ ...r, tenantId })) as T["$inferInsert"][]),
    update: (set: Partial<T["$inferInsert"]>, w?: SQL) => tx.update(table).set(set as never).where(where(w)),
    delete: (w?: SQL) => tx.delete(table).where(where(w)),
  };
}

type SelectOf<T extends TenantTable> = Promise<T["$inferSelect"][]> & {
  orderBy: (...c: (PgColumn | SQL)[]) => SelectOf<T>;
  limit: (n: number) => SelectOf<T>;
  offset: (n: number) => SelectOf<T>;
  for: (s: "update" | "share", o?: { skipLocked?: boolean; noWait?: boolean }) => SelectOf<T>;
};
