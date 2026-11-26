import { Module } from "@nestjs/common";
import { LeasesSetupJobs } from "./leases-setup.jobs";
import { LeasesSetupService } from "./leases-setup.service";

/** Loaded only by the nest-worker (worker.module.ts). */
@Module({ providers: [LeasesSetupService, LeasesSetupJobs] })
export class LeasesSetupWorkerModule {}
