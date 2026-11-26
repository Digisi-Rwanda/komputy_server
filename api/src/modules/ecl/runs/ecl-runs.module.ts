import { Module } from "@nestjs/common";
import { EclRunsController } from "./ecl-runs.controller";
import { EclRunsService } from "./ecl-runs.service";

@Module({ controllers: [EclRunsController], providers: [EclRunsService], exports: [EclRunsService] })
export class EclRunsModule {}
