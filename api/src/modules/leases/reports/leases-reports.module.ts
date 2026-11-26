import { LeasesPyJobs } from "../py-jobs";
import { Module } from "@nestjs/common";
import { LeasesReportsController } from "./leases-reports.controller";
import { LeasesReportsService } from "./leases-reports.service";

@Module({ controllers: [LeasesReportsController], providers: [LeasesPyJobs, LeasesReportsService], exports: [LeasesReportsService] })
export class LeasesReportsModule {}
