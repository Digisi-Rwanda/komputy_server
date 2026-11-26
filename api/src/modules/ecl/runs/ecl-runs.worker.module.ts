import { Module } from "@nestjs/common";
import { EclRunsJobs } from "./ecl-runs.jobs";
import { EclRunsService } from "./ecl-runs.service";

/** Loaded only by the nest-worker (worker.module.ts). */
@Module({ providers: [EclRunsService, EclRunsJobs] })
export class EclRunsWorkerModule {}
