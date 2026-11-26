import { Controller, Get, Query } from "@nestjs/common";
import { CurrentUser } from "@/core/auth/decorators";
import type { SessionUser } from "@/core/http/context";
import { Route } from "@/core/http/route";
import { FilterDto, PageOut } from "../audit/audit.dto";
import { ActivityService } from "./activity.service";

@Controller("activity")
export class ActivityController {
  constructor(private readonly svc: ActivityService) {}

  @Get()
  @Route({ auth: "user", permission: "activity.view", out: PageOut })
  list(@Query() q: FilterDto, @CurrentUser() u: SessionUser) { return this.svc.list(u, q); }
}
