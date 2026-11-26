import { Module } from "@nestjs/common";
import { EclSampleJobs } from "./ecl-sample.jobs";

/** Loaded only by the nest-worker (worker.module.ts). */
@Module({ providers: [EclSampleJobs] })
export class EclSampleWorkerModule {}
