import { Injectable } from "@nestjs/common";

/** nest-worker @Job / @Cron handlers for onboarding (owner: N1). Python jobs are NOT here: enqueue them via OutboxService. */
@Injectable()
export class OnboardingJobs {}
