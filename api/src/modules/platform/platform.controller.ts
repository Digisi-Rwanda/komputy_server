import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Res,
} from "@nestjs/common";
import type { FastifyReply } from "fastify";
import { CurrentUser } from "@/core/auth/decorators";
import type { SessionUser } from "@/core/http/context";
import { RawResponse } from "@/core/http/envelope";
import { Route } from "@/core/http/route";
import {
  AccountManagerDto,
  AddStaffDto,
  AuditOut,
  AuditQueryDto,
  CatalogDto,
  CatalogOut,
  ChangeEntitlementDto,
  CreateWorkspaceDto,
  DetailOut,
  EnginesOut,
  HealthOut,
  IdOut,
  LeadPatchDto,
  LeadsOut,
  MfaResetDto,
  NoteDto,
  Ok,
  OverviewOut,
  PeopleOut,
  PromoteDto,
  ProposedOut,
  PurgeDto,
  ReasonDto,
  StaffRoleDto,
  StatusOut,
  SupportDecisionDto,
  SupportRequestDto,
  WorkspaceStatusDto,
  IntakeAiDto,
  WorkspacesOut,
} from "./platform.dto";
import { PlatformService } from "./platform.service";
import { z } from "zod";

type U = SessionUser;

/** /api/platform (owner: N4): the staff console. Every route is staff-only; policy.ts narrows by staff role. */
@Controller("platform")
export class PlatformController {
  constructor(private readonly svc: PlatformService) {}

  @Get("overview")
  @Route({ auth: "staff", permission: "platform.view", out: OverviewOut })
  overview() {
    return this.svc.overview();
  }

  @Get("workspaces")
  @Route({ auth: "staff", permission: "platform.view", out: WorkspacesOut })
  workspaces() {
    return this.svc.listWorkspaces();
  }

  @Post("workspaces")
  @Route({
    auth: "staff",
    permission: "tenants.manage",
    out: IdOut,
    status: 201,
  })
  create(@Body() b: CreateWorkspaceDto, @CurrentUser() u: U) {
    return this.svc.createWorkspace(u, b);
  }

  @Get("workspaces/:id")
  @Route({ auth: "staff", permission: "platform.view", out: DetailOut })
  detail(@Param("id") id: string) {
    return this.svc.detail(id);
  }

  @Post("workspaces/:id/entitlements")
  @Route({
    auth: "staff",
    permission: "entitlements.propose",
    out: ProposedOut,
  })
  entitlement(
    @Param("id") id: string,
    @Body() b: ChangeEntitlementDto,
    @CurrentUser() u: U,
  ) {
    return this.svc.changeEntitlement(u, id, b);
  }

  @Post("workspaces/:id/status")
  @Route({ auth: "staff", permission: "tenants.manage", out: StatusOut })
  status(@Param("id") id: string, @Body() b: WorkspaceStatusDto) {
    return this.svc.setWorkspaceStatus(id, b.suspend, b.reason);
  }

  @Post("workspaces/:id/intake-ai")
  @Route({ auth: "staff", permission: "tenants.manage", out: Ok })
  intakeAi(@Param("id") id: string, @Body() b: IntakeAiDto) {
    return this.svc.setIntakeAi(id, b.enabled, b.reason);
  }

  @Put("workspaces/:id/account-manager")
  @Route({ auth: "staff", permission: "pipeline.manage", out: Ok })
  accountManager(@Param("id") id: string, @Body() b: AccountManagerDto) {
    return this.svc.setAccountManager(id, b.userId);
  }

  @Post("workspaces/:id/notes")
  @Route({ auth: "staff", permission: "notes.write", out: IdOut, status: 201 })
  note(@Param("id") id: string, @Body() b: NoteDto, @CurrentUser() u: U) {
    return this.svc.addNote(u, id, b.body);
  }

  @Post("workspaces/:id/support")
  @Route({
    auth: "staff",
    permission: "support.request",
    out: z.object({ id: z.string(), status: z.string() }),
    status: 201,
  })
  support(
    @Param("id") id: string,
    @Body() b: SupportRequestDto,
    @CurrentUser() u: U,
  ) {
    return this.svc.requestSupport(u, id, b.reason, b.minutes);
  }

  @Post("workspaces/:id/support/end")
  @Route({ auth: "staff", permission: "support.request", out: Ok })
  endSupport(@Param("id") id: string, @CurrentUser() u: U) {
    return this.svc.endMySupport(u, id);
  }

  @Post("workspaces/:id/purge")
  @Route({ auth: "staff", permission: "tenants.manage", stepUp: true, out: Ok })
  purge(@Param("id") id: string, @Body() b: PurgeDto, @CurrentUser() u: U) {
    return this.svc.purgeTenant(u, id, b.confirm, b.reason);
  }

  @Get("requests")
  @Route({ auth: "staff", permission: "platform.view", out: LeadsOut })
  leads() {
    return this.svc.leads();
  }

  @Patch("requests/:id")
  @Route({ auth: "staff", permission: "pipeline.manage", out: Ok })
  lead(@Param("id") id: string, @Body() b: LeadPatchDto, @CurrentUser() u: U) {
    return this.svc.updateLead(u, id, b);
  }

  @Get("users")
  @Route({ auth: "staff", permission: "platform.view", out: PeopleOut })
  people() {
    return this.svc.people();
  }

  @Post("users/:id/disable")
  @Route({ auth: "staff", permission: "users.manage", out: Ok })
  disable(@Param("id") id: string, @Body() b: ReasonDto, @CurrentUser() u: U) {
    return this.svc.setUserActive(u, id, false, b.reason);
  }

  @Post("users/:id/enable")
  @Route({ auth: "staff", permission: "users.manage", out: Ok })
  enable(@Param("id") id: string, @Body() b: ReasonDto, @CurrentUser() u: U) {
    return this.svc.setUserActive(u, id, true, b.reason);
  }

  @Post("users/:id/reset-mfa")
  @Route({ auth: "staff", permission: "users.manage", stepUp: true, out: Ok })
  resetMfa(@Param("id") id: string, @Body() b: MfaResetDto) {
    return this.svc.resetMfa(id, b.note);
  }

  @Post("staff")
  @Route({ auth: "staff", permission: "staff.manage", out: IdOut, status: 201 })
  addStaff(@Body() b: AddStaffDto) {
    return this.svc.addStaff(b.email, b.role);
  }

  @Put("staff/:id")
  @Route({ auth: "staff", permission: "staff.manage", out: Ok })
  staffRole(
    @Param("id") id: string,
    @Body() b: StaffRoleDto,
    @CurrentUser() u: U,
  ) {
    return this.svc.setStaffRole(u, id, b.role);
  }

  @Delete("staff/:id")
  @Route({ auth: "staff", permission: "staff.manage", out: Ok })
  removeStaff(@Param("id") id: string, @CurrentUser() u: U) {
    return this.svc.removeStaff(u, id);
  }

  @Get("catalog")
  @Route({ auth: "staff", permission: "platform.view", out: CatalogOut })
  catalog() {
    return this.svc.getCatalog();
  }

  @Put("catalog")
  @Route({ auth: "staff", permission: "catalog.publish", out: CatalogOut })
  saveCatalog(@Body() b: CatalogDto, @CurrentUser() u: U) {
    return this.svc.saveCatalog(u, b.draft, b.publish);
  }

  @Get("engines")
  @Route({ auth: "staff", permission: "platform.view", out: EnginesOut })
  engines() {
    return this.svc.engines();
  }

  @Post("engines/promote")
  @Route({ auth: "staff", permission: "engine.promote", stepUp: true, out: Ok })
  promote(@Body() b: PromoteDto, @CurrentUser() u: U) {
    return this.svc.promote(u, b.service, b.version);
  }

  @Get("health")
  @Route({ auth: "staff", permission: "platform.view", out: HealthOut })
  health() {
    return this.svc.health();
  }

  @Get("audit")
  @Route({ auth: "staff", permission: "platform.view", out: AuditOut })
  audit(@Query() q: AuditQueryDto) {
    return this.svc.platformAudit(q);
  }

  @Get("audit.csv")
  @RawResponse()
  @Route({ auth: "staff", permission: "platform.view" })
  async auditCsv(
    @Query() q: AuditQueryDto,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    reply
      .header("content-type", "text/csv; charset=utf-8")
      .header(
        "content-disposition",
        `attachment; filename="platform-audit-${new Date().toISOString().slice(0, 10)}.csv"`,
      );
    return this.svc.auditCsv(q);
  }
}

/** Client side of PA9: a workspace admin approves / denies Komputy Support, or ends a live session. */
@Controller("support-sessions")
export class SupportSessionsController {
  constructor(private readonly svc: PlatformService) {}

  @Post(":id/approve")
  @Route({ auth: "user", permission: "support.decide", out: StatusOut })
  approve(
    @Param("id") id: string,
    @Body() b: SupportDecisionDto,
    @CurrentUser() u: U,
  ) {
    return this.svc.decideSupport(u, id, "approve", b.note);
  }

  @Post(":id/deny")
  @Route({ auth: "user", permission: "support.decide", out: StatusOut })
  deny(
    @Param("id") id: string,
    @Body() b: SupportDecisionDto,
    @CurrentUser() u: U,
  ) {
    return this.svc.decideSupport(u, id, "deny", b.note);
  }

  @Post(":id/end")
  @Route({ auth: "user", permission: "support.decide", out: StatusOut })
  end(
    @Param("id") id: string,
    @Body() b: SupportDecisionDto,
    @CurrentUser() u: U,
  ) {
    return this.svc.decideSupport(u, id, "end", b.note);
  }
}
