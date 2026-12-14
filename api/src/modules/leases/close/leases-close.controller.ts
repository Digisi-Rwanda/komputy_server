import { Body, Controller, Get, Param, Patch, Post } from "@nestjs/common";
import { CurrentUser } from "@/core/auth/decorators";
import type { SessionUser } from "@/core/http/context";
import { Route } from "@/core/http/route";
import { CloseOut, RunOut, ConfirmedOut, ConfirmScheduledDto, LockDto, MatchOut, OkOut, PaymentsDto, PeriodsOut, QueuedOut, ReopenDto, ResolveDto, StepDto } from "./leases-close.dto";
import { LeasesCloseService } from "./leases-close.service";

/** /api/leases/close (owner: N3). Every handler uses @Route({...}). */
@Controller("leases/close")
export class LeasesCloseController {
  constructor(private readonly svc: LeasesCloseService) {}

  @Get("periods")
  @Route({ auth: "user", permission: "leases.view", out: PeriodsOut })
  periods(@CurrentUser() u: SessionUser) { return this.svc.periods(u); }

  @Get(":period")
  @Route({ auth: "user", permission: "leases.view", out: CloseOut })
  get(@Param("period") p: string, @CurrentUser() u: SessionUser) { return this.svc.get(u, p); }

  @Post(":period/start")
  @Route({ auth: "user", permission: "leases.prepare", out: OkOut })
  start(@Param("period") p: string, @CurrentUser() u: SessionUser) { return this.svc.start(u, p); }

  @Post(":period/run")
  @Route({ auth: "user", permission: "leases.prepare", out: RunOut })
  run(@Param("period") p: string, @CurrentUser() u: SessionUser) { return this.svc.run(u, p); }

  @Post(":period/steps/:step/complete")
  @Route({ auth: "user", permission: "leases.prepare", out: OkOut })
  step(@Param("period") p: string, @Param("step") s: string, @Body() b: StepDto, @CurrentUser() u: SessionUser) { return this.svc.completeStep(u, p, s, b.note, b.acceptWarning); }

  @Post(":period/generate")
  @Route({ auth: "user", permission: "leases.prepare", out: QueuedOut })
  generate(@Param("period") p: string, @CurrentUser() u: SessionUser) { return this.svc.generate(u, p); }

  @Post(":period/payments")
  @Route({ auth: "user", permission: "leases.prepare", out: MatchOut })
  payments(@Param("period") p: string, @Body() b: PaymentsDto, @CurrentUser() u: SessionUser) { return this.svc.uploadPayments(u, p, b.csv); }

  @Post(":period/payments/confirm-scheduled")
  @Route({ auth: "user", permission: "leases.prepare", out: ConfirmedOut })
  confirm(@Param("period") p: string, @Body() b: ConfirmScheduledDto, @CurrentUser() u: SessionUser) { return this.svc.confirmScheduled(u, p, b.note); }

  @Patch(":period/payments/:pid")
  @Route({ auth: "user", permission: "leases.prepare", out: OkOut })
  resolve(@Param("period") p: string, @Param("pid") pid: string, @Body() b: ResolveDto, @CurrentUser() u: SessionUser) { return this.svc.resolvePayment(u, p, pid, b.resolution, b.note, b.leaseId); }

  @Post(":period/lock")
  @Route({ auth: "user", permission: "leases.post", stepUp: true, out: OkOut })
  lock(@Param("period") p: string, @Body() b: LockDto, @CurrentUser() u: SessionUser) { return this.svc.lock(u, p, b.confirm); }

  @Post(":period/reopen")
  @Route({ auth: "user", permission: "leases.review", stepUp: true, out: OkOut })
  reopen(@Param("period") p: string, @Body() b: ReopenDto, @CurrentUser() u: SessionUser) { return this.svc.reopen(u, p, b.reason); }
}
