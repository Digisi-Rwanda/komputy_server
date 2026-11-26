import { Module } from "@nestjs/common";
import { EclReportsController } from "./ecl-reports.controller";
import { EclReportsService } from "./ecl-reports.service";

@Module({ controllers: [EclReportsController], providers: [EclReportsService], exports: [EclReportsService] })
export class EclReportsModule {}
