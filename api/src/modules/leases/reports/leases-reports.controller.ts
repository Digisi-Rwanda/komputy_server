import { Body, Controller, Get, Param, Post, Query } from "@nestjs/common";
import { CurrentUser } from "@/core/auth/decorators";
import type { SessionUser } from "@/core/http/context";
import { Route } from "@/core/http/route";
import { KindsOut, NotesOut, PortfolioOut, PortfolioQueryDto, QueuedOut, ReportDto, ReportsOut, UrlOut } from "./leases-reports.dto";
import { LeasesReportsService } from "./leases-reports.service";

/** /api/leases/reports (owner: N3). Every handler uses @Route({...}). */
@Controller("leases/reports")
export class LeasesReportsController {
  constructor(private readonly svc: LeasesReportsService) {}

  @Get("kinds")
  @Route({ auth: "user", permission: "leases.view", out: KindsOut })
  kinds() { return this.svc.kinds(); }

  @Get("portfolio")
  @Route({ auth: "user", permission: "leases.view", out: PortfolioOut })
  portfolio(@Query() q: PortfolioQueryDto, @CurrentUser() u: SessionUser) { return this.svc.portfolio(u, q.period); }

  @Get("notes")
  @Route({ auth: "user", permission: "leases.view", out: NotesOut })
  notes(@Query() q: PortfolioQueryDto, @CurrentUser() u: SessionUser) { return this.svc.notes(u, q.period); }

  @Get()
  @Route({ auth: "user", permission: "leases.view", out: ReportsOut })
  list(@CurrentUser() u: SessionUser) { return this.svc.list(u); }

  @Post()
  @Route({ auth: "user", permission: "leases.view", out: QueuedOut, status: 202 })
  request(@Body() b: ReportDto, @CurrentUser() u: SessionUser) { return this.svc.request(u, b.kind, b.period); }

  @Get(":id/download")
  @Route({ auth: "user", permission: "leases.view", out: UrlOut })
  download(@Param("id") id: string, @CurrentUser() u: SessionUser) { return this.svc.download(u, id); }
}
