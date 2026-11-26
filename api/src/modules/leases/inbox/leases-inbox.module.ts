import { Module } from "@nestjs/common";
import { LeasesInboxController } from "./leases-inbox.controller";
import { LeasesInboxService } from "./leases-inbox.service";

@Module({ controllers: [LeasesInboxController], providers: [LeasesInboxService], exports: [LeasesInboxService] })
export class LeasesInboxModule {}
