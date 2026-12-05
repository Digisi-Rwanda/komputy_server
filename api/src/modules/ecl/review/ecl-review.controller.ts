import { Body, Controller, Get, Param, Post } from "@nestjs/common";
import { CurrentUser } from "@/core/auth/decorators";
import type { SessionUser } from "@/core/http/context";
import { Route } from "@/core/http/route";
import { ws } from "../shared";
import { DecisionDto, RequiredDto, Reviewers, ReviewOut, SubmitDto } from "./ecl-review.dto";
import { EclReviewService } from "./ecl-review.service";

/** /api/ecl/runs/:id/review (owner: N2). Roles via @Route; maker-checker in the service (policy.canApprove). */
@Controller("ecl/runs/:id/review")
export class EclReviewController {
  constructor(private readonly svc: EclReviewService) {}

  @Get()
  @Route({ auth: "user", permission: "ecl.view", out: ReviewOut })
  get(@Param("id") id: string, @CurrentUser() u: SessionUser) { return this.svc.get(ws(u), id); }

  @Get("reviewers")
  @Route({ auth: "user", permission: "ecl.prepare", out: Reviewers })
  reviewers(@Param("id") id: string, @CurrentUser() u: SessionUser) { return this.svc.reviewers(ws(u), id); }

  @Post("comment")
  @Route({ auth: "user", permission: ["ecl.prepare", "ecl.review"], out: ReviewOut })
  comment(@Param("id") id: string, @Body() b: RequiredDto, @CurrentUser() u: SessionUser) { return this.svc.comment(ws(u), id, b.comment); }

  @Post("submit")
  @Route({ auth: "user", permission: "ecl.prepare", out: ReviewOut })
  submit(@Param("id") id: string, @Body() b: SubmitDto, @CurrentUser() u: SessionUser) { return this.svc.decide(ws(u), id, "submit", b.comment, b.reviewerId); }

  @Post("resubmit")
  @Route({ auth: "user", permission: "ecl.prepare", out: ReviewOut })
  resubmit(@Param("id") id: string, @Body() b: DecisionDto, @CurrentUser() u: SessionUser) { return this.svc.decide(ws(u), id, "resubmit", b.comment); }

  @Post("return")
  @Route({ auth: "user", permission: "ecl.review", stepUp: true, out: ReviewOut })
  ret(@Param("id") id: string, @Body() b: RequiredDto, @CurrentUser() u: SessionUser) { return this.svc.decide(ws(u), id, "return", b.comment); }

  @Post("sign-off")
  @Route({ auth: "user", permission: "ecl.review", stepUp: true, out: ReviewOut })
  signOff(@Param("id") id: string, @Body() b: DecisionDto, @CurrentUser() u: SessionUser) { return this.svc.decide(ws(u), id, "sign_off", b.comment); }

  @Post("archive")
  @Route({ auth: "user", permission: "ecl.review", out: ReviewOut })
  archive(@Param("id") id: string, @Body() b: DecisionDto, @CurrentUser() u: SessionUser) { return this.svc.decide(ws(u), id, "archive", b.comment); }
}
