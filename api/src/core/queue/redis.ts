import { Global, Inject, Module, type OnApplicationShutdown } from "@nestjs/common";
import IORedis, { type RedisOptions } from "ioredis";
import { ENV, type Env } from "../config/env";

export const REDIS = Symbol("REDIS");

/** Options from the full REDIS_URL: keeps rediss:// (TLS), username, password and db. BullMQ needs maxRetriesPerRequest null. */
export function redisOptions(url: string): RedisOptions {
  const u = new URL(url);
  return {
    host: u.hostname, port: Number(u.port || 6379),
    username: decodeURIComponent(u.username) || undefined, password: decodeURIComponent(u.password) || undefined,
    db: Number(u.pathname.slice(1) || 0), tls: u.protocol === "rediss:" ? {} : undefined, maxRetriesPerRequest: null,
  };
}

/** Shared command connection (rate limits, denylist, realtime publish, heartbeats). SUBSCRIBE uses its own duplicate. */
@Global()
@Module({
  providers: [{ provide: REDIS, inject: [ENV], useFactory: (e: Env) => new IORedis(redisOptions(e.REDIS_URL)) }],
  exports: [REDIS],
})
export class RedisModule implements OnApplicationShutdown {
  constructor(@Inject(REDIS) private readonly redis: IORedis) {}
  // Global modules shut down last, after the heartbeat and queues that still use this connection.
  async onApplicationShutdown() { await this.redis.quit().catch(() => null); }
}
