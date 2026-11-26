import { Module } from "@nestjs/common";
import { LeasesSetupController } from "./leases-setup.controller";
import { LeasesSetupService } from "./leases-setup.service";

@Module({ controllers: [LeasesSetupController], providers: [LeasesSetupService], exports: [LeasesSetupService] })
export class LeasesSetupModule {}
