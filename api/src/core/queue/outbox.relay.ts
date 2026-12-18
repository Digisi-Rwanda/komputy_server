// nest-worker only: moves committed outbox rows into BullMQ.
import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from "@nestjs/common";
import { and, inArray, isNotNull, isNull, lt, lte, sql } from "drizzle-orm";
import { idempotencyKeys, outbox } from "@/db/schema";
import type { QueueName } from "../db/outbox";
import { DB, type Db } from "../db/db";
import { TxService } from "../db/tx";
import { ALL_QUEUES, Cron, QueueService } from "./queues";

@Injectable()
export class OutboxRelay implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly log = new Logger("outbox");
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private stopped = false;

  constructor(@Inject(DB) private readonly db: Db, private readonly queues: QueueService, private readonly tx: TxService) {}

  onApplicationBootstrap() {
    const tick = () => {
      this.running = this.drain().catch((e: unknown) => this.log.error(e))
        .finally(() => { if (!this.stopped) this.timer = setTimeout(tick, 1_000); });
    };
    tick();
  }

  async onApplicationShutdown() {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.running;
  }

  @Cron("outbox.purge", "15 3 * * *")
  async purge() {
    await this.tx.runAsSystem((tx) => tx.delete(outbox).where(and(isNotNull(outbox.sentAt), lt(outbox.sentAt, sql`now() - interval '7 days'`))));
    await this.db.delete(idempotencyKeys).where(lt(idempotencyKeys.createdAt, sql`now() - interval '24 hours'`));
  }

  /** FOR UPDATE SKIP LOCKED: several relays never double-send; jobId `ob_<id>` dedups a re-relay after a crash. */
  private async drain() {
    for (;;) {
      const n = await this.tx.runAsSystem(async (tx) => {
        const rows = await tx.select().from(outbox).where(and(isNull(outbox.sentAt), lte(outbox.runAt, new Date())))
          .orderBy(outbox.id).limit(100).for("update", { skipLocked: true });
        for (const r of rows) {
          const queue = (ALL_QUEUES.includes(r.queue as QueueName) ? r.queue : "default") as QueueName;
          await this.queues.add(queue, r.type, r.payload, { jobId: `ob_${r.id}` });
        }
        if (rows.length) await tx.update(outbox).set({ sentAt: new Date() }).where(inArray(outbox.id, rows.map((r) => r.id)));
        return rows.length;
      });
      if (n < 100) return;
    }
  }
}
