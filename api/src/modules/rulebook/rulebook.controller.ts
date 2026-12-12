import { Body, Controller, Get, Param, Patch, Post } from "@nestjs/common";
import { CurrentUser } from "@/core/auth/decorators";
import type { SessionUser } from "@/core/http/context";
import { Route } from "@/core/http/route";
import { FileOut, IdOut, InForceOut, OkOut, RuleCompleteDto, RuleDraftDto, RulebookOut, RulePatchDto, RuleUploadDto, RuleUploadOut } from "./rulebook.dto";
import { RulebookService } from "./rulebook.service";

/** /api/platform/rulebook: Komputy staff keep the IFRS rulebook; only admins approve. */
@Controller("platform/rulebook")
export class PlatformRulebookController {
  constructor(private readonly svc: RulebookService) {}

  @Get()
  @Route({ auth: "staff", permission: "platform.view", out: RulebookOut })
  all() { return this.svc.all(); }

  @Post("rules")
  @Route({ auth: "staff", permission: "catalog.publish", out: IdOut, status: 201 })
  draft(@Body() b: RuleDraftDto, @CurrentUser() u: SessionUser) { return this.svc.draft(u, b); }

  @Patch("rules/:id")
  @Route({ auth: "staff", permission: "catalog.publish", out: OkOut })
  patch(@Param("id") id: string, @Body() b: RulePatchDto, @CurrentUser() u: SessionUser) { return this.svc.patch(u, id, b); }

  @Post("rules/:id/approve")
  @Route({ auth: "staff", permission: "catalog.publish", out: OkOut })
  approve(@Param("id") id: string, @CurrentUser() u: SessionUser) { return this.svc.decide(u, id, true); }

  @Post("rules/:id/reject")
  @Route({ auth: "staff", permission: "catalog.publish", out: OkOut })
  reject(@Param("id") id: string, @CurrentUser() u: SessionUser) { return this.svc.decide(u, id, false); }

  @Post("uploads")
  @Route({ auth: "staff", permission: "catalog.publish", out: RuleUploadOut, status: 201 })
  upload(@Body() b: RuleUploadDto, @CurrentUser() u: SessionUser) { return this.svc.upload(u, b); }

  @Post("uploads/:id/complete")
  @Route({ auth: "staff", permission: "catalog.publish", out: OkOut })
  complete(@Param("id") id: string, @Body() b: RuleCompleteDto, @CurrentUser() u: SessionUser) { return this.svc.complete(u, id, b); }

  @Get("uploads/:id/file")
  @Route({ auth: "staff", permission: "platform.view", out: FileOut })
  file(@Param("id") id: string) { return this.svc.file(id); }
}

/** /api/leases/rulebook: the provisions Komputy applies today, read-only for every workspace. */
@Controller("leases/rulebook")
export class LeasesRulebookController {
  constructor(private readonly svc: RulebookService) {}

  @Get()
  @Route({ auth: "user", permission: "leases.view", out: InForceOut })
  current(@CurrentUser() u: SessionUser) { return this.svc.current(u); }
}
