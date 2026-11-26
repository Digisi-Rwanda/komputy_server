import { LeasesPyJobs } from "../py-jobs";
import { Module } from "@nestjs/common";
import { LeasesRegisterController } from "./leases-register.controller";
import { LeasesRegisterService } from "./leases-register.service";

@Module({ controllers: [LeasesRegisterController], providers: [LeasesPyJobs, LeasesRegisterService], exports: [LeasesRegisterService] })
export class LeasesRegisterModule {}
