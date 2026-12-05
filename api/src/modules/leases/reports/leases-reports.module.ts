import { LeasesPyJobs } from "../py-jobs";
import { LeasesInboxModule } from "../inbox/leases-inbox.module";
import { LeasesDashboardController } from "./leases-dashboard.controller";
import { Module } from "@nestjs/common";
import { LeasesReportsController } from "./leases-reports.controller";
import { LeasesReportsService } from "./leases-reports.service";

@Module({ imports: [LeasesInboxModule], controllers: [LeasesReportsController, LeasesDashboardController], providers: [LeasesPyJobs, LeasesReportsService], exports: [LeasesReportsService] })
export class LeasesReportsModule {}
