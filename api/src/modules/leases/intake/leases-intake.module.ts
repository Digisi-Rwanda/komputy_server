import { Module } from "@nestjs/common";
import { RealtimeEmitModule } from "@/core/realtime/realtime.module";
import { LeasesImportsModule } from "../imports/leases-imports.module";
import { LeasesPyJobs } from "../py-jobs";
import { LeasesIntakeController } from "./leases-intake.controller";
import { LeasesIntakeService } from "./leases-intake.service";

@Module({ imports: [RealtimeEmitModule, LeasesImportsModule], controllers: [LeasesIntakeController], providers: [LeasesIntakeService, LeasesPyJobs] })
export class LeasesIntakeModule {}
