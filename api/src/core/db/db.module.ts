import { Global, Inject, Module, type OnApplicationShutdown } from "@nestjs/common";
import { ENV, type Env } from "../config/env";
import { AuditService } from "./audit";
import { DB, createDb, type Db } from "./db";
import { IdempotencyInterceptor } from "./idempotency";
import { OutboxService } from "./outbox";
import { TxService } from "./tx";

@Global()
@Module({
  providers: [
    { provide: DB, inject: [ENV], useFactory: (e: Env) => createDb(e.DATABASE_URL, e.DB_POOL_MAX) },
    TxService, OutboxService, AuditService, IdempotencyInterceptor,
  ],
  exports: [DB, TxService, OutboxService, AuditService, IdempotencyInterceptor],
})
export class DbModule implements OnApplicationShutdown {
  constructor(@Inject(DB) private readonly db: Db) {}
  async onApplicationShutdown() { await this.db.$client.end({ timeout: 5 }); }
}
