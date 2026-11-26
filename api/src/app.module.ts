import "./core/http/dto"; // must load right after nestjs-zod (resets its zod-3 error map)
import { Module } from "@nestjs/common";
import { APP_FILTER, APP_INTERCEPTOR, APP_PIPE } from "@nestjs/core";
import { ZodValidationPipe } from "nestjs-zod";
import { AuthCoreModule } from "./core/auth/auth-core.module";
import { ConfigModule } from "./core/config/env";
import { DbModule } from "./core/db/db.module";
import { ContextModule } from "./core/http/context";
import { EnvelopeInterceptor } from "./core/http/envelope";
import { AppExceptionFilter } from "./core/http/errors";
import { HealthController } from "./core/http/health.controller";
import { LoggerModule } from "./core/http/logger";
import { MailModule } from "./core/mail/mail.service";
import { QueueModule } from "./core/queue/queue.module";
import { RedisModule } from "./core/queue/redis";
import { RealtimeModule } from "./core/realtime/realtime.module";
import { StorageModule } from "./core/storage/storage.service";
import { FEATURE_MODULES } from "./modules";

@Module({
  imports: [ConfigModule, ContextModule, LoggerModule, RedisModule, DbModule, QueueModule, AuthCoreModule, StorageModule, MailModule, RealtimeModule, ...FEATURE_MODULES],
  controllers: [HealthController],
  providers: [
    { provide: APP_PIPE, useClass: ZodValidationPipe },
    { provide: APP_INTERCEPTOR, useClass: EnvelopeInterceptor },
    { provide: APP_FILTER, useClass: AppExceptionFilter },
  ],
})
export class AppModule {}
