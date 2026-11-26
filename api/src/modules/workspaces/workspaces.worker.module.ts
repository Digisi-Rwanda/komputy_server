import { Module } from "@nestjs/common";
import { WorkspacesJobs } from "./workspaces.jobs";

/** Loaded only by the nest-worker (worker.module.ts). */
@Module({ providers: [WorkspacesJobs] })
export class WorkspacesWorkerModule {}
