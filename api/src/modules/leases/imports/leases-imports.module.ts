import { Module } from "@nestjs/common";
import { LeasesImportsController } from "./leases-imports.controller";
import { LeasesImportsService } from "./leases-imports.service";

@Module({ controllers: [LeasesImportsController], providers: [LeasesImportsService], exports: [LeasesImportsService] })
export class LeasesImportsModule {}
