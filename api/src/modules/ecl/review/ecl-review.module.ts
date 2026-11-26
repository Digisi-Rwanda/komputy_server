import { Module } from "@nestjs/common";
import { EclReviewController } from "./ecl-review.controller";
import { EclReviewService } from "./ecl-review.service";

@Module({ controllers: [EclReviewController], providers: [EclReviewService], exports: [EclReviewService] })
export class EclReviewModule {}
