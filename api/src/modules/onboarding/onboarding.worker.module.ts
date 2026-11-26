import { Module } from "@nestjs/common";
import { OnboardingJobs } from "./onboarding.jobs";

/** Loaded only by the nest-worker (worker.module.ts). */
@Module({ providers: [OnboardingJobs] })
export class OnboardingWorkerModule {}
