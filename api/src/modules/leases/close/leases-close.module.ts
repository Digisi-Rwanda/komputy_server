import { Module } from "@nestjs/common";
import { LeasesCloseController } from "./leases-close.controller";
import { LeasesCloseService } from "./leases-close.service";

@Module({ controllers: [LeasesCloseController], providers: [LeasesCloseService], exports: [LeasesCloseService] })
export class LeasesCloseModule {}
