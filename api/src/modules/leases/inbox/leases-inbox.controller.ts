import { Controller, Get } from "@nestjs/common";
import { CurrentUser } from "@/core/auth/decorators";
import type { SessionUser } from "@/core/http/context";
import { Route } from "@/core/http/route";
import { InboxOut } from "./leases-inbox.dto";
import { LeasesInboxService } from "./leases-inbox.service";

/** /api/leases/inbox (owner: N3). Every handler uses @Route({...}). */
@Controller("leases/inbox")
export class LeasesInboxController {
  constructor(private readonly svc: LeasesInboxService) {}

  @Get()
  @Route({ auth: "user", permission: "leases.view", out: InboxOut })
  get(@CurrentUser() u: SessionUser) { return this.svc.get(u); }
}
