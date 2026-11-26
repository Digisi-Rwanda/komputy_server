import { Global, Module } from "@nestjs/common";
import { DiscoveryModule } from "@nestjs/core";
import { WorkerHeartbeat } from "./heartbeat";
import { JobExplorer } from "./job-explorer";
import { OutboxRelay } from "./outbox.relay";
import { QueueService } from "./queues";

/** Producers (api + worker). */
@Global()
@Module({ providers: [QueueService], exports: [QueueService] })
export class QueueModule {}

/** nest-worker only: consumers, crons, relay, heartbeat. */
@Module({ imports: [DiscoveryModule], providers: [JobExplorer, OutboxRelay, WorkerHeartbeat] })
export class QueueWorkerModule {}
