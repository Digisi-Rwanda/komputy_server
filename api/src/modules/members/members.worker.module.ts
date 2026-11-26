import { Module } from "@nestjs/common";
import { MembersJobs } from "./members.jobs";

/** Loaded only by the nest-worker (worker.module.ts). */
@Module({ providers: [MembersJobs] })
export class MembersWorkerModule {}
