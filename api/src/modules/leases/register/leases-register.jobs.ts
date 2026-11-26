import { Injectable } from "@nestjs/common";
import { OutboxService } from "@/core/db/outbox";
import { TxService } from "@/core/db/tx";
import { Cron } from "@/core/queue/queues";

/** nest-worker crons for leases (plan §4.3). The maths runs in Python; these only enqueue (system tx, every tenant). */
@Injectable()
export class LeasesRegisterJobs {
  constructor(private readonly tx: TxService, private readonly outbox: OutboxService) {}

  /** 06:00: Python leases.alerts_data finds expiries / due payments and queues notify.dispatch (event "alerts") per lease, deduped by lease_alerts_sent. */
  @Cron("leases.daily_alerts", "0 6 * * *")
  dailyAlerts() {
    return this.tx.runAsSystem((tx) => this.outbox.add(tx, { type: "leases.alerts_data", payload: { tenantId: null, asOf: new Date().toISOString().slice(0, 10) } }));
  }

  /** 02:30: recompute every book from its approved chain and flag mismatches (leases.verification_failed). */
  @Cron("leases.verify_books", "30 2 * * *")
  verifyBooks() {
    return this.tx.runAsSystem((tx) => this.outbox.add(tx, { type: "leases.verify_books", payload: { tenantId: null } }));
  }
}
