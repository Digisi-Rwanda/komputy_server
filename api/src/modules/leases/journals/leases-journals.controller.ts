import { Body, Controller, Get, Param, Post } from "@nestjs/common";
import { CurrentUser } from "@/core/auth/decorators";
import type { SessionUser } from "@/core/http/context";
import { Route } from "@/core/http/route";
import { BatchesOut, BatchOut, DownloadOut, OkOut, PostDto } from "./leases-journals.dto";
import { LeasesJournalsService } from "./leases-journals.service";

/** /api/leases/journals (owner: N3). Every handler uses @Route({...}). */
@Controller("leases/journals")
export class LeasesJournalsController {
  constructor(private readonly svc: LeasesJournalsService) {}

  @Get()
  @Route({ auth: "user", permission: "leases.view", out: BatchesOut })
  list(@CurrentUser() u: SessionUser) { return this.svc.list(u); }

  @Get(":code")
  @Route({ auth: "user", permission: "leases.view", out: BatchOut })
  get(@Param("code") code: string, @CurrentUser() u: SessionUser) { return this.svc.get(u, code); }

  @Post(":code/export")
  @Route({ auth: "user", permission: "leases.view", out: DownloadOut })
  export(@Param("code") code: string, @CurrentUser() u: SessionUser) { return this.svc.export(u, code); }

  @Post(":code/post")
  @Route({ auth: "user", permission: "leases.post", stepUp: true, out: OkOut })
  post(@Param("code") code: string, @Body() b: PostDto, @CurrentUser() u: SessionUser) { return this.svc.post(u, code, b.erpRef); }
}
