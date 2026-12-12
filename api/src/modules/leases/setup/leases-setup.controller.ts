import { Body, Controller, Get, Param, ParseIntPipe, Post, Put } from "@nestjs/common";
import { CurrentUser } from "@/core/auth/decorators";
import type { SessionUser } from "@/core/http/context";
import { Route } from "@/core/http/route";
import { EntityDto, EntityOut, OkOut, PeriodDto, SetupDecisionDto, SetupDto, SetupOut, VersionOut } from "./leases-setup.dto";
import { LeasesSetupService } from "./leases-setup.service";

/** /api/leases/setup (owner: N3). Every handler uses @Route({...}). */
@Controller("leases/setup")
export class LeasesSetupController {
  constructor(private readonly svc: LeasesSetupService) {}

  @Get()
  @Route({ auth: "user", permission: "leases.view", out: SetupOut })
  get(@CurrentUser() u: SessionUser) { return this.svc.get(u); }

  @Put("entity")
  @Route({ auth: "user", permission: "workspace.update", out: EntityOut })
  entity(@Body() b: EntityDto, @CurrentUser() u: SessionUser) { return this.svc.saveEntity(u, b); }

  @Post("periods")
  @Route({ auth: "user", permission: "workspace.update", out: OkOut, status: 201 })
  period(@Body() b: PeriodDto, @CurrentUser() u: SessionUser) { return this.svc.openFirstPeriod(u, b.key); }

  @Post(":kind")
  @Route({ auth: "user", permission: "workspace.update", out: VersionOut, status: 201 })
  submit(@Param("kind") kind: string, @Body() b: SetupDto, @CurrentUser() u: SessionUser) { return this.svc.submitSetup(u, kind, b); }

  @Post(":kind/:version/decision")
  @Route({ auth: "user", permission: "leases.review", out: OkOut })
  decide(@Param("kind") kind: string, @Param("version", ParseIntPipe) version: number, @Body() b: SetupDecisionDto, @CurrentUser() u: SessionUser) {
    return this.svc.decideSetup(u, kind, version, b.approve, b.comment);
  }
}
