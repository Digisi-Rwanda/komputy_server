import { Module } from "@nestjs/common";
import { AuditJobs } from "./audit.jobs";

/** Loaded only by the nest-worker. audit.verify cron: platform/system.jobs.ts (N4). */
@Module({ providers: [AuditJobs] })
export class AuditWorkerModule {}
