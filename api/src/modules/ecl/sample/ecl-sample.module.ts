import { Module } from "@nestjs/common";
import { EclRunsModule } from "../runs/ecl-runs.module";
import { EclSampleController } from "./ecl-sample.controller";
import { EclSampleService } from "./ecl-sample.service";

@Module({ imports: [EclRunsModule], controllers: [EclSampleController], providers: [EclSampleService], exports: [EclSampleService] })
export class EclSampleModule {}
