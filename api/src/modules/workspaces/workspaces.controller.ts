import { Body, Controller, Get, Param, Patch, Post, Put, Res } from "@nestjs/common";
import type { FastifyReply } from "fastify";
import { CurrentUser } from "@/core/auth/decorators";
import type { SessionUser } from "@/core/http/context";
import { Route } from "@/core/http/route";
import {
  AttentionOut, CloseDto, ClosingOut, CreateDto, CreatedOut, CurrentOut, LogoDto, LogoOut, MineOut, NextOut, OkOut, ProfileDto, SecurityDto, SecurityOut, SelectDto, TransferDto, ExportQueuedOut } from "./workspaces.dto";
import { WorkspacesService } from "./workspaces.service";

/** /api/workspaces: picker + switcher (active workspace lives in the token claims), CA6/CA7/CA9, NA5. */
@Controller("workspaces")
export class WorkspacesController {
  constructor(private readonly svc: WorkspacesService) {}

  @Get()
  @Route({ auth: "user", out: MineOut })
  mine(@CurrentUser() u: SessionUser) { return this.svc.mine(u.id); }

  @Post()
  @Route({ auth: "user", out: CreatedOut })
  create(@Body() b: CreateDto, @CurrentUser() u: SessionUser, @Res({ passthrough: true }) r: FastifyReply) { return this.svc.create(r, u, b); }

  @Post("select")
  @Route({ auth: "user", idempotent: false, supportOk: true, out: NextOut })
  select(@Body() b: SelectDto, @CurrentUser() u: SessionUser, @Res({ passthrough: true }) r: FastifyReply) { return this.svc.select(r, u, b.workspaceId, b.next); }

  @Post(":id/leave")
  @Route({ auth: "user", out: OkOut })
  leave(@Param("id") id: string, @CurrentUser() u: SessionUser, @Res({ passthrough: true }) r: FastifyReply) { return this.svc.leave(r, u, id); }

  @Get("current")
  @Route({ auth: "user", permission: "workspace.view", out: CurrentOut })
  current(@CurrentUser() u: SessionUser) { return this.svc.current(u); }

  @Get("current/attention")
  @Route({ auth: "user", permission: "workspace.view", out: AttentionOut })
  attention(@CurrentUser() u: SessionUser) { return this.svc.attention(u); }

  @Patch("current/profile")
  @Route({ auth: "user", permission: "workspace.update", out: CurrentOut })
  profile(@Body() b: ProfileDto, @CurrentUser() u: SessionUser) { return this.svc.updateProfile(u, b); }

  @Put("current/logo")
  @Route({ auth: "user", permission: "workspace.update", out: LogoOut })
  logo(@Body() b: LogoDto, @CurrentUser() u: SessionUser) { return this.svc.setLogo(u, b.logo); }

  @Get("current/security")
  @Route({ auth: "user", permission: "security.manage", out: SecurityOut })
  security(@CurrentUser() u: SessionUser) { return this.svc.security(u); }

  @Patch("current/security")
  @Route({ auth: "user", permission: "security.manage", out: SecurityOut })
  updateSecurity(@Body() b: SecurityDto, @CurrentUser() u: SessionUser) { return this.svc.updateSecurity(u, b); }

  @Post("current/transfer-ownership")
  @Route({ auth: "user", permission: "ownership.transfer", stepUp: true, out: OkOut })
  transfer(@Body() b: TransferDto, @CurrentUser() u: SessionUser, @Res({ passthrough: true }) r: FastifyReply) { return this.svc.transferOwnership(r, u, b.membershipId); }

  /** close: true starts the 30-day closing period (step-up); close: false cancels it. */
  @Post("current/export")
  @Route({ auth: "user", permission: "workspace.update", stepUp: true, out: ExportQueuedOut, status: 202 })
  exportData(@CurrentUser() u: SessionUser) { return this.svc.requestExport(u); }

  @Post("current/closing")
  @Route({ auth: "user", permission: "workspace.close", stepUp: true, out: ClosingOut })
  closing(@Body() b: CloseDto, @CurrentUser() u: SessionUser) { return this.svc.setClosing(u, b); }
}
