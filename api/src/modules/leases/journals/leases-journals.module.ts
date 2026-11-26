import { Module } from "@nestjs/common";
import { LeasesJournalsController } from "./leases-journals.controller";
import { LeasesJournalsService } from "./leases-journals.service";

@Module({ controllers: [LeasesJournalsController], providers: [LeasesJournalsService], exports: [LeasesJournalsService] })
export class LeasesJournalsModule {}
