import { Controller, Get } from "@nestjs/common";
import { CurrentUser } from "@/core/auth/decorators";
import type { SessionUser } from "@/core/http/context";
import { Route } from "@/core/http/route";
import { DashboardOut } from "./leases-reports.dto";
import { LeasesReportsService } from "./leases-reports.service";

/** GET /api/leases/dashboard (N6). Static path: wins over the register's /leases/:id. */
@Controller("leases")
export class LeasesDashboardController {
  constructor(private readonly svc: LeasesReportsService) {}

  @Get("dashboard")
  @Route({ auth: "user", permission: "leases.view", out: DashboardOut })
  dashboard(@CurrentUser() u: SessionUser) { return this.svc.dashboard(u); }
}
