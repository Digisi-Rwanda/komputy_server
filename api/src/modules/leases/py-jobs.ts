// Synchronous Python jobs for the leases UI (draft calculation, event preview, read-model reports): enqueue and await
// the BullMQ result. Conductor decision: only these wait; every other job goes through the outbox.
import { Injectable, type OnModuleDestroy } from "@nestjs/common";
import { QueueEvents } from "bullmq";
import { JOBS, type JobPayload, type JobResult } from "@/contracts/jobs";
import { AppError } from "@/core/http/errors";
import { QueueService } from "@/core/queue/queues";

type SyncJob = "leases.calculate" | "leases.event_preview" | "leases.report" | "leases.intake_check" | "leases.intake_commit";
const STATUS: Record<string, number> = {
  LEASE_INVALID: 422,
  LEASE_CONFLICT: 409,
  LEASE_FORBIDDEN: 403,
  LEASE_NOT_FOUND: 404,
};

@Injectable()
export class LeasesPyJobs implements OnModuleDestroy {
  private events?: QueueEvents;
  constructor(private readonly queues: QueueService) {}

  async run<N extends SyncJob>(
    name: N,
    payload: JobPayload<N>,
    timeoutMs = 30_000,
  ): Promise<JobResult<N>> {
    const c = JOBS[name];
    this.events ??= new QueueEvents("leases", {
      connection: this.queues.connection,
      prefix: this.queues.prefix,
    });
    await this.events.waitUntilReady();
    const job = await this.queues.add(
      "leases",
      name,
      c.payload.parse(payload),
      { attempts: 1 },
    ); // the person is waiting: no silent retries
    let out: unknown;
    try {
      out = await job.waitUntilFinished(this.events, timeoutMs);
    } catch (e) {
      // UserFacingError reaches us as "LEASE_INVALID: message"
      const m = /^(LEASE_[A-Z_]+): (.*)$/s.exec(
        e instanceof Error ? e.message : String(e),
      );
      if (m) throw new AppError(STATUS[m[1]] ?? 422, m[1].toLowerCase(), m[2]);
      if (e instanceof Error && /timed out|before finished/i.test(e.message))
        throw new AppError(
          504,
          "engine_timeout",
          "The calculation engine is busy. Try again in a moment.",
        );
      throw new AppError(
        502,
        "engine_failed",
        "The calculation failed. Try again, and contact support if it keeps failing.",
      );
    }
    return c.result.parse(out) as JobResult<N>;
  }

  async onModuleDestroy() {
    await this.events?.close();
  }
}

/** Raise the first engine validation error as a field error (service._raise_first). */
export function raiseEngineErrors(errors: Record<string, unknown>) {
  const [k, msg] = Object.entries(errors)[0] ?? [];
  if (k)
    throw new AppError(422, "lease_invalid", String(msg), { [k]: String(msg) });
}
