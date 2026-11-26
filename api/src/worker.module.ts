import { Module } from "@nestjs/common";
import { ConfigModule } from "./core/config/env";
import { DbModule } from "./core/db/db.module";
import { ContextModule } from "./core/http/context";
import { LoggerModule } from "./core/http/logger";
import { MailModule } from "./core/mail/mail.service";
import { QueueModule, QueueWorkerModule } from "./core/queue/queue.module";
import { RedisModule } from "./core/queue/redis";
import { RealtimeEmitModule } from "./core/realtime/realtime.module";
import { StorageModule } from "./core/storage/storage.service";
import { WORKER_FEATURE_MODULES } from "./modules";

/** nest-worker: outbox relay, Nest queues (critical/default/bulk), crons, email, heartbeat. No HTTP. */
@Module({
  imports: [ConfigModule, ContextModule, LoggerModule, RedisModule, DbModule, QueueModule, QueueWorkerModule, StorageModule, MailModule, RealtimeEmitModule, ...WORKER_FEATURE_MODULES],
})
export class WorkerModule {}
