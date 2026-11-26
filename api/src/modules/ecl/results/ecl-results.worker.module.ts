import { Module } from "@nestjs/common";
import { EclResultsJobs } from "./ecl-results.jobs";
import { EclResultsService } from "./ecl-results.service";

/** Loaded only by the nest-worker (worker.module.ts). */
@Module({ providers: [EclResultsService, EclResultsJobs] })
export class EclResultsWorkerModule {}
