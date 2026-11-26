import { Module } from "@nestjs/common";
import { LeasesCloseJobs } from "./leases-close.jobs";
import { LeasesCloseService } from "./leases-close.service";

/** Loaded only by the nest-worker (worker.module.ts). */
@Module({ providers: [LeasesCloseService, LeasesCloseJobs] })
export class LeasesCloseWorkerModule {}
