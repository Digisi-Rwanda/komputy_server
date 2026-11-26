import { Module } from "@nestjs/common";
import { FilesJobs } from "./files.jobs";

/** Loaded only by the nest-worker (worker.module.ts). */
@Module({ providers: [FilesJobs] })
export class FilesWorkerModule {}
