import { Body, Controller, Delete, Get, Param, Patch, Post } from "@nestjs/common";
import { CurrentUser } from "@/core/auth/decorators";
import type { SessionUser } from "@/core/http/context";
import { Route } from "@/core/http/route";
import { InviteDto, InvitedOut, MembersOut, OkOut, RemindDto, SentOut, ServiceRoleDto, StatusDto, WorkspaceRoleDto } from "./members.dto";
import { MembersService } from "./members.service";

/** /api/members (CA2) and /api/members/invites (CA3). Ids are membership ids; invite rows in the list are `inv:<invitationId>`. */
@Controller("members")
export class MembersController {
  constructor(private readonly svc: MembersService) {}

  @Get()
  @Route({ auth: "user", permission: "members.view", out: MembersOut })
  list(@CurrentUser() u: SessionUser) { return this.svc.list(u); }

  @Patch(":id/service-role")
  @Route({ auth: "user", permission: "members.manage", out: OkOut })
  serviceRole(@Param("id") id: string, @Body() b: ServiceRoleDto, @CurrentUser() u: SessionUser) { return this.svc.setServiceRole(u, id, b.service, b.role); }

  @Patch(":id/workspace-role")
  @Route({ auth: "user", permission: "members.manage", out: OkOut })
  workspaceRole(@Param("id") id: string, @Body() b: WorkspaceRoleDto, @CurrentUser() u: SessionUser) { return this.svc.setWorkspaceRole(u, id, b.role); }

  @Patch(":id/status")
  @Route({ auth: "user", permission: "members.manage", out: OkOut })
  status(@Param("id") id: string, @Body() b: StatusDto, @CurrentUser() u: SessionUser) { return this.svc.setStatus(u, id, b.status); }

  @Delete(":id")
  @Route({ auth: "user", permission: "members.manage", out: OkOut })
  remove(@Param("id") id: string, @CurrentUser() u: SessionUser) { return this.svc.remove(u, id); }

  @Post(":id/reset-mfa")
  @Route({ auth: "user", permission: "members.manage", stepUp: true, out: OkOut })
  resetMfa(@Param("id") id: string, @CurrentUser() u: SessionUser) { return this.svc.resetMfa(u, id); }

  @Post("remind-mfa")
  @Route({ auth: "user", permission: "members.manage", out: SentOut })
  remind(@Body() b: RemindDto, @CurrentUser() u: SessionUser) { return this.svc.remindMfa(u, b.membershipIds); }

  @Post("invites")
  @Route({ auth: "user", permission: "invites.manage", out: InvitedOut })
  invite(@Body() b: InviteDto, @CurrentUser() u: SessionUser) { return this.svc.invite(u, b as never); }

  @Post("invites/:id/resend")
  @Route({ auth: "user", permission: "invites.manage", out: OkOut })
  resend(@Param("id") id: string, @CurrentUser() u: SessionUser) { return this.svc.resendInvite(u, id); }

  @Delete("invites/:id")
  @Route({ auth: "user", permission: "invites.manage", out: OkOut })
  revoke(@Param("id") id: string, @CurrentUser() u: SessionUser) { return this.svc.revokeInvite(u, id); }
}
