// nest-worker only: discovers @Job/@Cron handlers and runs one BullMQ Worker per Nest queue.
import { Injectable, Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from "@nestjs/common";
import { DiscoveryService, MetadataScanner, Reflector } from "@nestjs/core";
import { Worker, type Job as BullJob } from "bullmq";
import { ClsService } from "nestjs-cls";
import { JOBS } from "@/contracts/jobs";
import type { RequestStore } from "../http/context";
import { CONCURRENCY, CRON_META, JOB_META, NEST_QUEUES, QueueService } from "./queues";

type Handler = (data: unknown, job: BullJob) => Promise<unknown>;

@Injectable()
export class JobExplorer implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly log = new Logger("queue");
  private readonly workers: Worker[] = [];

  constructor(
    private readonly discovery: DiscoveryService,
    private readonly scanner: MetadataScanner,
    private readonly reflector: Reflector,
    private readonly queues: QueueService,
    private readonly cls: ClsService<RequestStore>,
  ) {}

  async onApplicationBootstrap() {
    const handlers = new Map<string, Handler>();
    const crons: { name: string; pattern: string }[] = [];
    for (const w of this.discovery.getProviders()) {
      const inst: unknown = w.instance;
      if (!inst || typeof inst !== "object") continue;
      const proto = Object.getPrototypeOf(inst) as Record<string, unknown>;
      for (const m of this.scanner.getAllMethodNames(proto)) {
        const fn = proto[m];
        if (typeof fn !== "function") continue;
        const job = this.reflector.get<string | undefined>(JOB_META, fn);
        const cron = this.reflector.get<{ name: string; pattern: string } | undefined>(CRON_META, fn);
        const name = job ?? cron?.name;
        if (!name) continue;
        if (handlers.has(name)) throw new Error(`duplicate job handler: ${name}`);
        handlers.set(name, (fn as Handler).bind(inst));
        if (cron) crons.push(cron);
      }
    }

    for (const q of NEST_QUEUES) {
      const worker = new Worker(q, async (job) => {
        const h = handlers.get(job.name);
        if (!h) throw new Error(`no handler for job ${job.name}`);
        const c = (JOBS as Record<string, { payload: { parse(v: unknown): unknown } }>)[job.name];
        const data = c ? c.payload.parse(job.data) : job.data;
        return this.cls.run(() => {
          this.cls.set("user", null);
          this.cls.set("requestId", String(job.id));
          this.cls.set("tenantId", (data as { tenantId?: string } | null)?.tenantId ?? null);
          return h(data, job);
        });
      }, { connection: this.queues.connection, prefix: this.queues.prefix, concurrency: CONCURRENCY[q] });
      worker.on("failed", (job, err) => {
        if (job && job.attemptsMade >= (job.opts.attempts ?? 1)) this.log.error({ event: "queue.dlq", queue: q, job: job.name, id: job.id, err: err.message });
      });
      worker.on("error", (err) => this.log.error(err));
      this.workers.push(worker);
    }

    for (const c of crons) await this.queues.get("default").upsertJobScheduler(c.name, { pattern: c.pattern }, { name: c.name });
    this.log.log(`nest-worker up: ${handlers.size} handlers, ${crons.length} crons`);
  }

  async onApplicationShutdown() {
    await Promise.all(this.workers.map((w) => w.close())); // waits for active jobs
  }
}
