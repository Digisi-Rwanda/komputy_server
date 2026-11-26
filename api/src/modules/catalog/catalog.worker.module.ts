import { Module } from "@nestjs/common";
import { CatalogJobs } from "./catalog.jobs";

/** Loaded only by the nest-worker (worker.module.ts). */
@Module({ providers: [CatalogJobs] })
export class CatalogWorkerModule {}
