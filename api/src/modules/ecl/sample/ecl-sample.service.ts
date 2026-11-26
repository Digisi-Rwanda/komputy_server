import { Injectable } from "@nestjs/common";
import { AuditService } from "@/core/db/audit";
import { OutboxService } from "@/core/db/outbox";
import { TxService } from "@/core/db/tx";
import { AppError } from "@/core/http/errors";
import { sql } from "drizzle-orm";
import { runView, SAMPLE_PERIOD, type WsUser } from "../shared";
import { EclRunsService } from "../runs/ecl-runs.service";

/** Onboarding sample run (engine runs/sample.py): flagged "Sample data", never counts towards quota; the worker loads the bundled workbooks. */
@Injectable()
export class EclSampleService {
  constructor(private readonly tx: TxService, private readonly outbox: OutboxService, private readonly audit: AuditService, private readonly runs: EclRunsService) {}

  create(u: WsUser) {
    return this.tx.run(async (tx) => {
      const [e] = (await tx.execute(sql`select state from entitlements where tenant_id = ${u.tenantId} and service = 'ecl'`)) as unknown as { state: string }[];
      if (!e || !["active", "trial"].includes(e.state)) throw new AppError(403, "service_read_only", "ECL is read-only for this workspace. Ask your admin to restore access.");
      const id = await this.runs.insertRun(tx, u, { name: "Sample run · Mar 2025" }, SAMPLE_PERIOD);
      await this.outbox.add(tx, { type: "ecl.sample_run", payload: { tenantId: u.tenantId, runId: id, requestedBy: u.id } });
      await this.audit.record(tx, { action: "ecl.run.create", entity: "ecl.run", entityId: id, after: { name: "Sample run · Mar 2025", sample: true, description: "Sample data" } });
      return runView(tx, u.tenantId, id);
    });
  }
}
