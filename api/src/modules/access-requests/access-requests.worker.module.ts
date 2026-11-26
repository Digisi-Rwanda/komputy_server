import { Module } from "@nestjs/common";
import { AccessRequestsJobs } from "./access-requests.jobs";

/** Loaded only by the nest-worker (worker.module.ts). */
@Module({ providers: [AccessRequestsJobs] })
export class AccessRequestsWorkerModule {}
