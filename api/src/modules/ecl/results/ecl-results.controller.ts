import { Controller, Get, Param, Query } from "@nestjs/common";
import { z } from "zod";
import { CurrentUser } from "@/core/auth/decorators";
import type { SessionUser } from "@/core/http/context";
import { Route } from "@/core/http/route";
import { RunView, ws } from "../shared";
import {
  AuditRow, CompareQueryDto, Comparison, Dashboard, ExceptionPage, ExceptionsQueryDto, Explorer, ExplorerQueryDto, Input, LoanDetail, LoanPage,
  LoansQueryDto, Methodology, MovementStep, Output, PdMatrix, PdMatrixQueryDto, SegmentRow, Summary, TrendPoint,
} from "./ecl-results.dto";
import { EclResultsService } from "./ecl-results.service";

/** /api/ecl/... result reads (owner: N2). All GET, ecl.view. */
@Controller("ecl")
export class EclResultsController {
  constructor(private readonly svc: EclResultsService) {}

  @Get("dashboard")
  @Route({ auth: "user", permission: "ecl.view", out: Dashboard })
  dashboard(@CurrentUser() u: SessionUser) { return this.svc.dashboard(ws(u)); }

  @Get("trend")
  @Route({ auth: "user", permission: "ecl.view", out: z.array(TrendPoint) })
  trend(@CurrentUser() u: SessionUser) { return this.svc.trend(ws(u)); }

  @Get("compare")
  @Route({ auth: "user", permission: "ecl.view", out: Comparison })
  compare(@Query() q: CompareQueryDto, @CurrentUser() u: SessionUser) { return this.svc.compare(ws(u), q.a, q.b); }

  @Get("computed-runs")
  @Route({ auth: "user", permission: "ecl.view", out: z.array(RunView) })
  computed(@CurrentUser() u: SessionUser) { return this.svc.computedRuns(ws(u)); }

  @Get("runs/:id/summary")
  @Route({ auth: "user", permission: "ecl.view", out: Summary })
  summary(@Param("id") id: string, @CurrentUser() u: SessionUser) { return this.svc.summary(ws(u), id); }

  @Get("runs/:id/segments")
  @Route({ auth: "user", permission: "ecl.view", out: z.array(SegmentRow) })
  segments(@Param("id") id: string, @CurrentUser() u: SessionUser) { return this.svc.segments(ws(u), id); }

  @Get("runs/:id/loans")
  @Route({ auth: "user", permission: "ecl.view", out: LoanPage })
  loans(@Param("id") id: string, @Query() q: LoansQueryDto, @CurrentUser() u: SessionUser) { return this.svc.loans(ws(u), id, q); }

  @Get("runs/:id/loans/:loanId")
  @Route({ auth: "user", permission: "ecl.view", out: LoanDetail })
  loan(@Param("id") id: string, @Param("loanId") loanId: string, @CurrentUser() u: SessionUser) { return this.svc.loan(ws(u), id, loanId); }

  @Get("runs/:id/exceptions")
  @Route({ auth: "user", permission: "ecl.view", out: ExceptionPage })
  exceptions(@Param("id") id: string, @Query() q: ExceptionsQueryDto, @CurrentUser() u: SessionUser) { return this.svc.exceptions(ws(u), id, q); }

  @Get("runs/:id/reconciliation")
  @Route({ auth: "user", permission: "ecl.view", out: z.unknown() })
  reconciliation(@Param("id") id: string, @CurrentUser() u: SessionUser) { return this.svc.reconciliation(ws(u), id); }

  @Get("runs/:id/inputs")
  @Route({ auth: "user", permission: "ecl.view", out: z.array(Input) })
  inputs(@Param("id") id: string, @CurrentUser() u: SessionUser) { return this.svc.inputs(ws(u), id); }

  @Get("runs/:id/outputs")
  @Route({ auth: "user", permission: "ecl.view", out: z.array(Output) })
  outputs(@Param("id") id: string, @CurrentUser() u: SessionUser) { return this.svc.outputs(ws(u), id); }

  @Get("runs/:id/methodology")
  @Route({ auth: "user", permission: "ecl.view", out: Methodology })
  methodology(@Param("id") id: string, @CurrentUser() u: SessionUser) { return this.svc.methodology(ws(u), id); }

  @Get("runs/:id/audit")
  @Route({ auth: "user", permission: "ecl.view", out: z.array(AuditRow) })
  audit(@Param("id") id: string, @CurrentUser() u: SessionUser) { return this.svc.audit(ws(u), id); }

  @Get("runs/:id/explorer")
  @Route({ auth: "user", permission: "ecl.view", out: Explorer })
  explorer(@Param("id") id: string, @Query() q: ExplorerQueryDto, @CurrentUser() u: SessionUser) { return this.svc.explorer(ws(u), id, q.segment, q.top); }

  @Get("runs/:id/pd-matrix")
  @Route({ auth: "user", permission: "ecl.view", out: PdMatrix })
  pdMatrix(@Param("id") id: string, @Query() q: PdMatrixQueryDto, @CurrentUser() u: SessionUser) { return this.svc.pdMatrix(ws(u), id, q.segment, q.month); }

  @Get("runs/:id/movement")
  @Route({ auth: "user", permission: "ecl.view", out: z.array(MovementStep) })
  movement(@Param("id") id: string, @CurrentUser() u: SessionUser) { return this.svc.movement(ws(u), id); }
}
