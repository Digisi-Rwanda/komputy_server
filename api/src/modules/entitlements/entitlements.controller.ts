import { Controller, Get } from "@nestjs/common";
import { z } from "zod";
import { CurrentUser } from "@/core/auth/decorators";
import type { SessionUser } from "@/core/http/context";
import { Route } from "@/core/http/route";
import { EntitlementOut, SeatsOut, ServicesOut } from "./entitlements.dto";
import { EntitlementsService } from "./entitlements.service";

/** /api/entitlements: what the active workspace may use (hub cards, locked pages, usage meter, trial banners) + CA4. */
@Controller("entitlements")
export class EntitlementsController {
  constructor(private readonly svc: EntitlementsService) {}

  @Get()
  @Route({ auth: "user", permission: "workspace.view", out: z.array(EntitlementOut) })
  list(@CurrentUser() u: SessionUser) { return this.svc.list(u); }

  @Get("seats")
  @Route({ auth: "user", permission: "members.view", out: SeatsOut })
  seats(@CurrentUser() u: SessionUser) { return this.svc.seats(u); }

  @Get("services")
  @Route({ auth: "user", permission: "services.request", out: ServicesOut })
  services(@CurrentUser() u: SessionUser) { return this.svc.services(u); }
}
