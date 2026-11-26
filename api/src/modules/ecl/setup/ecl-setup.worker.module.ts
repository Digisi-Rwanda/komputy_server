import { Module } from "@nestjs/common";
import { EclSetupJobs } from "./ecl-setup.jobs";
import { EclSetupService } from "./ecl-setup.service";

/** Loaded only by the nest-worker (worker.module.ts). */
@Module({ providers: [EclSetupService, EclSetupJobs] })
export class EclSetupWorkerModule {}
