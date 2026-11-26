import { Module } from "@nestjs/common";
import { ActivityJobs } from "./activity.jobs";

/** Loaded only by the nest-worker (worker.module.ts). */
@Module({ providers: [ActivityJobs] })
export class ActivityWorkerModule {}
