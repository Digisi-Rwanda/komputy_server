import { Module } from "@nestjs/common";
import { AccountJobs } from "./account.jobs";

/** Loaded only by the nest-worker (worker.module.ts). */
@Module({ providers: [AccountJobs] })
export class AccountWorkerModule {}
