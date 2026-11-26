import { hostname } from "node:os";
import { Inject, Injectable, type OnApplicationShutdown, type OnModuleInit } from "@nestjs/common";
import type IORedis from "ioredis";
import pkg from "../../../package.json";
import { NEST_QUEUES } from "./queues";
import { REDIS } from "./redis";

/** Same key + JSON shape as workers/runtime/heartbeat.py: `worker:heartbeat:<name>`, every 10 s, TTL 30 s. */
export const HEARTBEAT_PREFIX = "worker:heartbeat:";
const SHA = process.env.GIT_SHA ?? process.env.RENDER_GIT_COMMIT;
export const VERSION = SHA ? `${pkg.version}+${SHA}` : pkg.version;
export type Heartbeat = { name: string; version: string; host: string; pid: number; queues: string[]; startedAt: string; at: string };

@Injectable()
export class WorkerHeartbeat implements OnModuleInit, OnApplicationShutdown {
  private timer?: NodeJS.Timeout;
  private readonly key = `${HEARTBEAT_PREFIX}nest-worker`;
  private readonly startedAt = new Date().toISOString();
  constructor(@Inject(REDIS) private readonly redis: IORedis) {}

  async onModuleInit() {
    const beat = () => {
      const hb: Heartbeat = { name: "nest-worker", version: VERSION, host: hostname(), pid: process.pid, queues: [...NEST_QUEUES], startedAt: this.startedAt, at: new Date().toISOString() };
      return this.redis.set(this.key, JSON.stringify(hb), "EX", 30).catch(() => null);
    };
    await beat();
    this.timer = setInterval(() => void beat(), 10_000);
  }

  async onApplicationShutdown() {
    clearInterval(this.timer);
    await this.redis.del(this.key).catch(() => null);
  }
}
