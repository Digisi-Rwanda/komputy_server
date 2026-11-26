import { Injectable } from "@nestjs/common";
import { outbox } from "@/db/schema";
import { JOBS, type JobName, type JobPayload } from "@/contracts/jobs";
import { newId } from "./ids";
import type { Tx } from "./db";

export type QueueName = "critical" | "default" | "bulk" | "ecl-io" | "ecl-calc" | "leases";
/** Jobs that are not in contracts/jobs (Nest-only, internal payloads) say their queue; default "default". */
export type OutboxEvent =
  | { [N in JobName]: { type: N; payload: JobPayload<N>; tenantId?: string | null; runAt?: Date } }[JobName]
  | { type: string; payload: unknown; queue?: Exclude<QueueName, "ecl-io" | "ecl-calc" | "leases">; tenantId?: string | null; runAt?: Date };

@Injectable()
export class OutboxService {
  /**
   * Insert inside the business tx so the job exists iff the tx commits. Contract jobs (Python and shared) are
   * validated here and routed to their queue from contracts/jobs; OutboxRelay moves the row to BullMQ within ~1 s.
   */
  async add(tx: Tx, e: OutboxEvent) {
    const c = (JOBS as Record<string, (typeof JOBS)[JobName]>)[e.type];
    const payload = c ? c.payload.parse(e.payload) : e.payload;
    const queue = c ? c.queue : ("queue" in e && e.queue) || "default";
    const tenantId = e.tenantId ?? (payload as { tenantId?: string | null } | null)?.tenantId ?? null;
    const id = newId();
    await tx.insert(outbox).values({ id, tenantId, type: e.type, queue, payload: payload ?? {}, runAt: e.runAt ?? new Date() });
    return id; // BullMQ jobId is `ob_<id>` (OutboxRelay)
  }
}
