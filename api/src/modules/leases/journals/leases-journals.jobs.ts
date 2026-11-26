import { Injectable } from "@nestjs/common";

/** nest-worker @Job / @Cron handlers for leases/journals (owner: N3). Python jobs are NOT here: enqueue them via OutboxService. */
@Injectable()
export class LeasesJournalsJobs {}
