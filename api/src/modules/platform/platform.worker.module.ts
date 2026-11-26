import { Module } from "@nestjs/common";
import { PlatformJobs } from "./platform.jobs";
import { PlatformService } from "./platform.service";
import { SystemJobs } from "./system.jobs";

/** Loaded only by the nest-worker (worker.module.ts). */
@Module({ providers: [PlatformService, PlatformJobs, SystemJobs] })
export class PlatformWorkerModule {}
