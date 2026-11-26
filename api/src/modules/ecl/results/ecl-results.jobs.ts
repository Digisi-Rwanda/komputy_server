import { Injectable } from "@nestjs/common";

/** nest-worker @Job / @Cron handlers for ecl/results (owner: N2). Python jobs are NOT here: enqueue them via OutboxService. */
@Injectable()
export class EclResultsJobs {}
