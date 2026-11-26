import { Module } from "@nestjs/common";
import { EclSetupController } from "./ecl-setup.controller";
import { EclSetupService } from "./ecl-setup.service";

@Module({ controllers: [EclSetupController], providers: [EclSetupService], exports: [EclSetupService] })
export class EclSetupModule {}
