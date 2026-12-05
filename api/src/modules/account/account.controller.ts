import { Body, Controller, Delete, Get, Param, Patch, Post, Put, Query, Res } from "@nestjs/common";
import type { FastifyReply } from "fastify";
import { CurrentUser } from "@/core/auth/decorators";
import type { SessionUser } from "@/core/http/context";
import { RawResponse } from "@/core/http/envelope";
import { notFound } from "@/core/http/errors";
import { Route } from "@/core/http/route";
import {
  AccountOut, AppearanceDto, AppearanceOut, CodeDto, CodesOut, EmailChangeDto, MfaSetupOut, OkOut, PasswordChangeDto, PasswordDto, PhotoDto, PhotoOut, ProfileDto, SecurityEventsOut, SecurityEventsQueryDto, SessionsOut,
} from "./account.dto";
import { AccountService } from "./account.service";

/** /api/account (NA3 profile, NA4 security, appearance). Works without an active workspace. */
@Controller("account")
export class AccountController {
  constructor(private readonly svc: AccountService) {}

  @Get()
  @Route({ auth: "user", out: AccountOut })
  get(@CurrentUser() u: SessionUser) { return this.svc.get(u); }

  @Patch("profile")
  @Route({ auth: "user", out: AccountOut })
  profile(@Body() b: ProfileDto, @CurrentUser() u: SessionUser) { return this.svc.updateProfile(u, b); }

  @Put("photo")
  @Route({ auth: "user", out: PhotoOut })
  photo(@Body() b: PhotoDto, @CurrentUser() u: SessionUser) { return this.svc.setPhoto(u, b.photo); }

  @Get("avatar/:userId")
  @Route({ auth: "user" })
  @RawResponse()
  async avatar(@Param("userId") id: string, @Res() r: FastifyReply) {
    const a = await this.svc.avatar(id);
    if (!a) throw notFound("Photo");
    return r.header("content-type", a.type).header("cache-control", "private, max-age=86400").send(a.bytes);
  }

  @Put("appearance")
  @Route({ auth: "user", out: AppearanceOut })
  appearance(@Body() b: AppearanceDto, @CurrentUser() u: SessionUser) { return this.svc.setAppearance(u, { ...b }); }

  @Post("email-change")
  @Route({ auth: "user", limit: "auth", out: OkOut })
  email(@Body() b: EmailChangeDto, @CurrentUser() u: SessionUser) { return this.svc.requestEmailChange(u, b.email); }

  @Post("password")
  @Route({ auth: "user", limit: "auth", out: OkOut })
  password(@Body() b: PasswordChangeDto, @CurrentUser() u: SessionUser) { return this.svc.changePassword(u, b.current, b.next); }

  @Post("mfa/setup")
  @Route({ auth: "user", limit: "auth", out: MfaSetupOut })
  mfaSetup(@Body() b: PasswordDto, @CurrentUser() u: SessionUser) { return this.svc.startMfa(u, b.password); }

  @Post("mfa/verify")
  @Route({ auth: "user", limit: "auth", out: OkOut })
  mfaVerify(@Body() b: CodeDto, @CurrentUser() u: SessionUser, @Res({ passthrough: true }) r: FastifyReply) { return this.svc.verifyMfa(r, u, b.code); }

  @Post("mfa/disable")
  @Route({ auth: "user", limit: "auth", out: OkOut })
  mfaDisable(@Body() b: PasswordDto, @CurrentUser() u: SessionUser, @Res({ passthrough: true }) r: FastifyReply) { return this.svc.disableMfa(r, u, b.password); }

  @Post("mfa/backup-codes")
  @Route({ auth: "user", limit: "auth", out: CodesOut })
  codes(@Body() b: PasswordDto, @CurrentUser() u: SessionUser) { return this.svc.regenerateCodes(u, b.password); }

  @Get("security-events")
  @Route({ auth: "user", out: SecurityEventsOut })
  securityEvents(@Query() q: SecurityEventsQueryDto, @CurrentUser() u: SessionUser) { return this.svc.securityEvents(u, q.limit, q.cursor); }

  @Get("sessions")
  @Route({ auth: "user", out: SessionsOut })
  sessions(@CurrentUser() u: SessionUser) { return this.svc.sessions(u); }

  @Delete("sessions/:id")
  @Route({ auth: "user", out: OkOut })
  revoke(@Param("id") id: string, @CurrentUser() u: SessionUser) { return this.svc.revokeSession(u, id); }

  @Post("sessions/revoke-others")
  @Route({ auth: "user", out: OkOut })
  revokeOthers(@CurrentUser() u: SessionUser) { return this.svc.revokeOthers(u); }
}
