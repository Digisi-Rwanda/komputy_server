import { Module } from "@nestjs/common";
import { LeasesInboxJobs } from "./leases-inbox.jobs";
import { LeasesInboxService } from "./leases-inbox.service";

/** Loaded only by the nest-worker (worker.module.ts). */
@Module({ providers: [LeasesInboxService, LeasesInboxJobs] })
export class LeasesInboxWorkerModule {}
