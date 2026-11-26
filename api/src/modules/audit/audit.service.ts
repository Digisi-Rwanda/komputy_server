import { Injectable } from "@nestjs/common";
import { AuditService as AuditCore } from "@/core/db/audit";
import { TxService } from "@/core/db/tx";
import type { SessionUser } from "@/core/http/context";
import { listAudit, toCsv, type AuditFilter } from "./audit.read";

/** CA8 workspace audit log (admins): filters, CSV export, hash chain verify. Writes go through core AuditService.record. */
@Injectable()
export class AuditService {
  constructor(private readonly tx: TxService, private readonly core: AuditCore) {}

  list(u: SessionUser, f: AuditFilter) { return this.tx.run((tx) => listAudit(tx, u.tenantId!, f)); }

  async csv(u: SessionUser, f: Omit<AuditFilter, "limit" | "before">) {
    const { items } = await this.tx.run((tx) => listAudit(tx, u.tenantId!, { ...f, limit: 5000 }));
    return toCsv(items);
  }

  /** The chain spans every tenant, so it is walked as system; only ok/brokenAt leave the server. */
  async verify() {
    const broken = await this.tx.runAsSystem((tx) => this.core.verify(tx));
    return { ok: broken === null, brokenAt: broken };
  }
}
