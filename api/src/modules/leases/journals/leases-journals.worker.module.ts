import { Module } from "@nestjs/common";
import { LeasesJournalsJobs } from "./leases-journals.jobs";
import { LeasesJournalsService } from "./leases-journals.service";

/** Loaded only by the nest-worker (worker.module.ts). */
@Module({ providers: [LeasesJournalsService, LeasesJournalsJobs] })
export class LeasesJournalsWorkerModule {}
