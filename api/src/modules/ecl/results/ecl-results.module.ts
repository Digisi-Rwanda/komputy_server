import { Module } from "@nestjs/common";
import { EclResultsController } from "./ecl-results.controller";
import { EclResultsService } from "./ecl-results.service";

@Module({ controllers: [EclResultsController], providers: [EclResultsService], exports: [EclResultsService] })
export class EclResultsModule {}
