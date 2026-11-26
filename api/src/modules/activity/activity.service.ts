import { Injectable } from "@nestjs/common";
import { TxService } from "@/core/db/tx";
import type { SessionUser } from "@/core/http/context";
import { listAudit, type AuditFilter } from "../audit/audit.read";

/** /activity: the same workspace trail every member can read (original page used listAudit too). */
@Injectable()
export class ActivityService {
  constructor(private readonly tx: TxService) {}
  // Members see the trail, not where people signed in from (ip / user agent stay admin-only).
  async list(u: SessionUser, f: AuditFilter) {
    const p = await this.tx.run((tx) => listAudit(tx, u.tenantId!, f));
    return { ...p, items: p.items.map((e) => ({ ...e, ip: null, userAgent: null })) };
  }
}
