import { Controller, Get, Inject, Res } from "@nestjs/common";
import type { FastifyReply } from "fastify";
import { HeadBucketCommand } from "@aws-sdk/client-s3";
import { count, isNull } from "drizzle-orm";
import { sql } from "drizzle-orm";
import type IORedis from "ioredis";
import { outbox } from "@/db/schema";
import { Public } from "../auth/decorators";
import { EnvSchema } from "../config/env";
import { DB, type Db } from "../db/db";
import { TxService } from "../db/tx";
import { HEARTBEAT_PREFIX, VERSION, type Heartbeat } from "../queue/heartbeat";
import { ALL_QUEUES, QueueService } from "../queue/queues";
import { REDIS } from "../queue/redis";
import { StorageService } from "../storage/storage.service";
import { RawResponse } from "./envelope";

/** Expected workers (env EXPECTED_WORKERS); ready reports each one's heartbeat. Module-level: platform.service reads it too. */
export const EXPECTED_WORKERS = EnvSchema.shape.EXPECTED_WORKERS.parse(process.env.EXPECTED_WORKERS);
const timed = async (fn: () => Promise<unknown>) => {
  const t = Date.now();
  try { await fn(); return { status: "up" as const, ms: Date.now() - t }; } catch (e) { return { status: "down" as const, error: (e as Error).message }; }
};

@Controller("health")
@Public()
@RawResponse()
export class HealthController {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(REDIS) private readonly redis: IORedis,
    private readonly storage: StorageService,
    private readonly queues: QueueService,
    private readonly tx: TxService,
  ) {}

  @Get()
  live() { return { status: "ok", version: VERSION }; }

  /** 503 when db/redis/s3 is down; a missing worker only degrades (the API itself is fine). */
  @Get("ready")
  async ready(@Res({ passthrough: true }) reply: FastifyReply) {
    const [db, redis, s3] = await Promise.all([
      timed(() => this.db.execute(sql`select 1`)),
      timed(() => this.redis.ping()),
      timed(() => this.storage.s3.send(new HeadBucketCommand({ Bucket: this.storage.bucket }))),
    ]);
    const keys = await this.redis.keys(`${HEARTBEAT_PREFIX}*`).catch(() => [] as string[]); // a handful of keys: KEYS is fine
    const beats = (await Promise.all(keys.map((k) => this.redis.get(k)))).flatMap((v) => (v ? [JSON.parse(v) as Heartbeat] : []));
    const workers = Object.fromEntries(EXPECTED_WORKERS.map((n) => {
      const hb = beats.find((b) => b.name === n);
      return [n, hb ? { status: "up", version: hb.version, queues: hb.queues, at: hb.at, skew: hb.version !== VERSION } : { status: "down" }];
    }));
    const queues = Object.fromEntries(await Promise.all(ALL_QUEUES.map(async (q) =>
      [q, await this.queues.get(q).getJobCounts("waiting", "active", "delayed", "failed").catch(() => null)] as const)));
    const [unsent] = await this.tx.runAsSystem((tx) => tx.select({ n: count() }).from(outbox).where(isNull(outbox.sentAt))).catch(() => [{ n: -1 }]);
    const infraDown = [db, redis, s3].some((c) => c.status === "down");
    const workerDown = Object.values(workers).some((w) => w.status === "down");
    reply.status(infraDown ? 503 : 200);
    return { status: infraDown ? "down" : workerDown ? "degraded" : "ok", version: VERSION, checks: { db, redis, s3 }, workers, queues, outbox: { unsent: unsent.n } };
  }
}
