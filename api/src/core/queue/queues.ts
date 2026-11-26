import { Inject, Injectable, type OnApplicationShutdown, SetMetadata } from "@nestjs/common";
import { Queue, type ConnectionOptions, type JobsOptions } from "bullmq";
import { JOBS } from "@/contracts/jobs";
import { ENV, type Env } from "../config/env";
import type { QueueName } from "../db/outbox";
import { redisOptions } from "./redis";

/** Consumed by the nest-worker. */
export const NEST_QUEUES = ["critical", "default", "bulk"] as const;
/** Consumed by the Python workers (py-ecl-io, py-ecl-calc, py-leases). */
export const PY_QUEUES = ["ecl-io", "ecl-calc", "leases"] as const;
export const ALL_QUEUES: readonly QueueName[] = [...NEST_QUEUES, ...PY_QUEUES];
export const CONCURRENCY: Record<(typeof NEST_QUEUES)[number], number> = { critical: 10, default: 10, bulk: 2 };

export const JOB_META = "komputy:job";
export const CRON_META = "komputy:cron";
/** Nest-worker handler for jobs named `name` (any Nest queue). Discovered only in the worker process. */
export const Job = (name: string) => SetMetadata(JOB_META, name);
/** Repeatable job scheduled on the `default` queue; the decorated method is its handler. */
export const Cron = (name: string, pattern: string) => SetMetadata(CRON_META, { name, pattern });

const IO_OPTS: JobsOptions = { attempts: 3, backoff: { type: "exponential", delay: 2_000 } };
const BASE: JobsOptions = { removeOnComplete: { count: 1_000, age: 86_400 }, removeOnFail: { count: 10_000 } }; // failed set = dead letter queue

/** Job options from the contract: compute / import commit / journals never auto-retry (user retries from the UI). */
export function jobOptions(name: string): JobsOptions {
  const c = (JOBS as Record<string, { retry: boolean }>)[name];
  return { ...BASE, ...(c && !c.retry ? { attempts: 1 } : IO_OPTS) };
}

@Injectable()
export class QueueService implements OnApplicationShutdown {
  readonly connection: ConnectionOptions;
  readonly prefix: string;
  private readonly byName = new Map<QueueName, Queue>();

  constructor(@Inject(ENV) env: Env) {
    this.connection = redisOptions(env.REDIS_URL);
    this.prefix = env.BULLMQ_PREFIX; // Python workers use the same prefix
    for (const q of ALL_QUEUES) this.byName.set(q, new Queue(q, { connection: this.connection, prefix: this.prefix }));
  }

  get(queue: QueueName): Queue { return this.byName.get(queue)!; }

  /** Only OutboxRelay and crons call this; features write the outbox (OutboxService.add) instead. */
  add(queue: QueueName, name: string, data: unknown, opts?: JobsOptions) {
    return this.get(queue).add(name, data, { ...jobOptions(name), ...opts });
  }

  async onApplicationShutdown() { await Promise.all([...this.byName.values()].map((q) => q.close())); }
}
