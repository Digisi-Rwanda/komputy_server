import { Controller, Get, Post, Query, Res } from "@nestjs/common";
import type { FastifyReply } from "fastify";
import { CurrentUser } from "@/core/auth/decorators";
import type { SessionUser } from "@/core/http/context";
import { RawResponse } from "@/core/http/envelope";
import { Route } from "@/core/http/route";
import { FilterDto, PageOut, VerifyOut } from "./audit.dto";
import { AuditService } from "./audit.service";

/** /api/audit (CA8, admins). */
@Controller("audit")
export class AuditController {
  constructor(private readonly svc: AuditService) {}

  @Get()
  @Route({ auth: "user", permission: "audit.view", out: PageOut })
  list(@Query() q: FilterDto, @CurrentUser() u: SessionUser) { return this.svc.list(u, q); }

  @Get("export.csv")
  @Route({ auth: "user", permission: "audit.view" })
  @RawResponse()
  async csv(@Query() q: FilterDto, @CurrentUser() u: SessionUser, @Res() r: FastifyReply) {
    const body = await this.svc.csv(u, q);
    return r.header("content-type", "text/csv; charset=utf-8").header("content-disposition", `attachment; filename="audit-log-${new Date().toISOString().slice(0, 10)}.csv"`).send(body);
  }

  @Post("verify")
  @Route({ auth: "user", permission: "audit.view", idempotent: false, out: VerifyOut })
  verify() { return this.svc.verify(); }
}
