import { LeasesPyJobs } from "../py-jobs";
import { Module } from "@nestjs/common";
import { LeasesReportsJobs } from "./leases-reports.jobs";
import { LeasesReportsService } from "./leases-reports.service";
import { LeasesInboxService } from "../inbox/leases-inbox.service";

/** Loaded only by the nest-worker (worker.module.ts). */
@Module({ providers: [LeasesPyJobs, LeasesReportsService, LeasesReportsJobs, LeasesInboxService] })
export class LeasesReportsWorkerModule {}
