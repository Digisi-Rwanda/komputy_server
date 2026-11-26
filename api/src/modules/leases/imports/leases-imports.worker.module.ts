import { Module } from "@nestjs/common";
import { LeasesImportsJobs } from "./leases-imports.jobs";
import { LeasesImportsService } from "./leases-imports.service";

/** Loaded only by the nest-worker (worker.module.ts). */
@Module({ providers: [LeasesImportsService, LeasesImportsJobs] })
export class LeasesImportsWorkerModule {}
