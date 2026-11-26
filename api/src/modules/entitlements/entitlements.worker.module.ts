import { Module } from "@nestjs/common";
import { EntitlementsJobs } from "./entitlements.jobs";

/** Loaded only by the nest-worker. Expiry + trial reminder crons: platform/system.jobs.ts (N4). */
@Module({ providers: [EntitlementsJobs] })
export class EntitlementsWorkerModule {}
