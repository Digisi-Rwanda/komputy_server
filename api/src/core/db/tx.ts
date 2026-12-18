import { Inject, Injectable } from "@nestjs/common";
import { ClsService } from "nestjs-cls";
import { sql } from "drizzle-orm";
import type { RequestStore } from "../http/context";
import { DB, type Db, type Tx } from "./db";

const RETRYABLE = new Set(["40001", "40P01"]); // serialization_failure, deadlock_detected
const pgCode = (e: unknown): unknown => (e instanceof Error ? ((e as { code?: unknown }).code ?? pgCode(e.cause)) : undefined);
export type TxOpts = { isolation?: "serializable"; tenantId?: string | null };

@Injectable()
export class TxService {
  constructor(@Inject(DB) private readonly db: Db, private readonly cls: ClsService<RequestStore>) {}

  /** Current tenant: the signed-in user's workspace (HTTP) or payload.tenantId (jobs, set by JobExplorer). */
  tenantId(): string | null {
    if (!this.cls.isActive()) return null;
    return this.cls.get("user")?.tenantId ?? this.cls.get("tenantId") ?? null;
  }

  /** Transaction with `SET LOCAL app.tenant_id` so RLS hides other tenants' rows even if a filter is forgotten.
   *  With no current tenant it sees no tenant rows at all. `{ tenantId: null }` asks for system access, as runAsSystem. */
  run<T>(fn: (tx: Tx) => Promise<T>, opts: TxOpts = {}): Promise<T> {
    return this.exec(fn, opts.tenantId !== undefined ? opts.tenantId : this.tenantId(), opts.tenantId === null, opts);
  }

  /** Cross-tenant work (crons, staff console, sign-in): app.system is what lets every row through, and only here. */
  runAsSystem<T>(fn: (tx: Tx) => Promise<T>, opts: Omit<TxOpts, "tenantId"> = {}): Promise<T> {
    return this.exec(fn, null, true, opts);
  }

  private async exec<T>(fn: (tx: Tx) => Promise<T>, tenantId: string | null, system: boolean, opts: TxOpts): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.db.transaction(async (tx) => {
          await tx.execute(sql`select set_config('app.tenant_id', ${tenantId ?? ""}, true), set_config('app.system', ${system ? "on" : "off"}, true)`);
          return fn(tx);
        }, opts.isolation ? { isolationLevel: opts.isolation } : undefined);
      } catch (e) {
        if (attempt >= 3 || !RETRYABLE.has(String(pgCode(e)))) throw e;
      }
    }
  }
}
