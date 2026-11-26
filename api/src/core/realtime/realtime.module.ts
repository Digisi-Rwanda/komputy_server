import { Global, Module } from "@nestjs/common";
import { RealtimeController } from "./realtime.controller";
import { RealtimeService } from "./realtime.service";

@Global()
@Module({ controllers: [RealtimeController], providers: [RealtimeService], exports: [RealtimeService] })
export class RealtimeModule {}

/** nest-worker: emit only (no SSE controller). */
@Global()
@Module({ providers: [RealtimeService], exports: [RealtimeService] })
export class RealtimeEmitModule {}
