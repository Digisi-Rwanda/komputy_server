import { Body, Controller, Get, Patch } from "@nestjs/common";
import { CurrentUser } from "@/core/auth/decorators";
import type { SessionUser } from "@/core/http/context";
import { Route } from "@/core/http/route";
import { MeDto, OnboardingOut, SaveDto } from "./onboarding.dto";
import { OnboardingService } from "./onboarding.service";

/** /api/onboarding: checklist (workspace), welcome/tour/sample-run state (per person). The sample run itself: /api/ecl/sample (N2). */
@Controller("onboarding")
export class OnboardingController {
  constructor(private readonly svc: OnboardingService) {}

  @Get()
  @Route({ auth: "user", permission: "workspace.view", out: OnboardingOut })
  get(@CurrentUser() u: SessionUser) { return this.svc.get(u); }

  @Patch()
  @Route({ auth: "user", permission: "workspace.view", out: OnboardingOut })
  save(@Body() b: SaveDto, @CurrentUser() u: SessionUser) { return this.svc.save(u, b); }

  @Patch("me")
  @Route({ auth: "user", permission: "workspace.view", out: OnboardingOut })
  me(@Body() b: MeDto, @CurrentUser() u: SessionUser) { return this.svc.saveMe(u, b); }
}
