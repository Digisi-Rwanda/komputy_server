import { Module } from "@nestjs/common";
import { EclReportsJobs } from "./ecl-reports.jobs";
import { EclReportsService } from "./ecl-reports.service";

/** Loaded only by the nest-worker (worker.module.ts). */
@Module({ providers: [EclReportsService, EclReportsJobs] })
export class EclReportsWorkerModule {}
