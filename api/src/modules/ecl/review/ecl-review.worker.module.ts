import { Module } from "@nestjs/common";
import { EclReviewJobs } from "./ecl-review.jobs";
import { EclReviewService } from "./ecl-review.service";

/** Loaded only by the nest-worker (worker.module.ts). */
@Module({ providers: [EclReviewService, EclReviewJobs] })
export class EclReviewWorkerModule {}
