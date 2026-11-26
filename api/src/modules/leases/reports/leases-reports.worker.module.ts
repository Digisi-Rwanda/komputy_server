import { LeasesPyJobs } from "../py-jobs";
import { Module } from "@nestjs/common";
import { LeasesReportsJobs } from "./leases-reports.jobs";
import { LeasesReportsService } from "./leases-reports.service";

/** Loaded only by the nest-worker (worker.module.ts). */
@Module({ providers: [LeasesPyJobs, LeasesReportsService, LeasesReportsJobs] })
export class LeasesReportsWorkerModule {}
