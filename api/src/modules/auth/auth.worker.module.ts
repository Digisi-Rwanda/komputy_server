import { Module } from "@nestjs/common";
import { AuthJobs } from "./auth.jobs";

/** Loaded only by the nest-worker (worker.module.ts). AuthService needs TokenService (HTTP only), so only crons here. */
@Module({ providers: [AuthJobs] })
export class AuthWorkerModule {}
