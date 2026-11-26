import { Body, Controller, Get, Param, Post } from "@nestjs/common";
import { z } from "zod";
import { CurrentUser } from "@/core/auth/decorators";
import type { SessionUser } from "@/core/http/context";
import { Route } from "@/core/http/route";
import { AskAdminDto, ContactDto, ContactOut, DecideDto, EmailOut, LockedOut, MoreDto, OkOut, RefOut, RequestOut, RequestServiceDto, SubscribeDto, TrialDto, WaitlistDto } from "./access-requests.dto";
import { AccessRequestsService } from "./access-requests.service";

/** /api/access-requests: locked pages (AC2-AC5), CA4 levers, CA5 decisions, public site forms. Staff pipeline: platform (N4). */
@Controller("access-requests")
export class AccessRequestsController {
  constructor(private readonly svc: AccessRequestsService) {}

  @Post("ask-admin")
  @Route({ auth: "user", permission: "access.request", out: RefOut })
  ask(@Body() b: AskAdminDto, @CurrentUser() u: SessionUser) { return this.svc.askAdmin(u, b.service, b.note, b.adminId); }

  @Post("trial")
  @Route({ auth: "user", permission: "access.request", out: RefOut })
  trial(@Body() b: TrialDto, @CurrentUser() u: SessionUser) { return this.svc.startTrial(u, b.service, b.ack); }

  @Post("more-capacity")
  @Route({ auth: "user", permission: "services.request", out: RefOut })
  more(@Body() b: MoreDto, @CurrentUser() u: SessionUser) { return this.svc.requestMore(u, b.option, b.note); }

  @Post("service")
  @Route({ auth: "user", permission: "services.request", out: RefOut })
  service(@Body() b: RequestServiceDto, @CurrentUser() u: SessionUser) { return this.svc.requestService(u, b); }

  @Get("locked/:service")
  @Route({ auth: "user", permission: "access.request", out: LockedOut })
  locked(@Param("service") service: string, @CurrentUser() u: SessionUser) { return this.svc.locked(u, service); }

  @Get()
  @Route({ auth: "user", permission: "requests.decide", out: z.array(RequestOut) })
  list(@CurrentUser() u: SessionUser) { return this.svc.list(u); }

  @Post(":id/decision")
  @Route({ auth: "user", permission: "requests.decide", out: OkOut })
  decide(@Param("id") id: string, @Body() b: DecideDto, @CurrentUser() u: SessionUser) { return this.svc.decide(u, id, b); }

  @Post("public/contact")
  @Route({ auth: "public", limit: "auth", out: ContactOut })
  contact(@Body() b: ContactDto) { return this.svc.contact(b); }

  @Post("public/subscribe")
  @Route({ auth: "public", limit: "auth", out: EmailOut })
  subscribe(@Body() b: SubscribeDto) { return this.svc.subscribe(b.email, b.website); }

  @Post("public/waitlist")
  @Route({ auth: "public", limit: "auth", out: EmailOut })
  waitlist(@Body() b: WaitlistDto) { return this.svc.waitlist(b.email, b.service, b.website); }
}
