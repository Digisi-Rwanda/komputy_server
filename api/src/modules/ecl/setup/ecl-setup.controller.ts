import { Body, Controller, Delete, Get, Param, Patch, Post, Put } from "@nestjs/common";
import { z } from "zod";
import { CurrentUser } from "@/core/auth/decorators";
import type { SessionUser } from "@/core/http/context";
import { Route } from "@/core/http/route";
import { ws } from "../shared";
import {
  BatchCollateralDto, BatchSegmentsDto, DefaultsDto, DefaultsOut, CollateralOut, CreateCollateralDto, CreateSegmentDto, Download, Ok, SegmentOut, SetupOut,
  TemplateOut, ThresholdsDto, ThresholdsOut, UpdateCollateralDto, UpdateSegmentDto,
} from "./ecl-setup.dto";
import { EclSetupService } from "./ecl-setup.service";

/** /api/ecl/setup (owner: N2). Reads: any ECL member; writes: reviewers and workspace admins (ecl.review). */
@Controller("ecl/setup")
export class EclSetupController {
  constructor(private readonly svc: EclSetupService) {}

  @Get()
  @Route({ auth: "user", permission: "ecl.view", out: SetupOut })
  all(@CurrentUser() u: SessionUser) { return this.svc.all(ws(u)); }

  @Get("segments")
  @Route({ auth: "user", permission: "ecl.view", out: z.array(SegmentOut) })
  segments(@CurrentUser() u: SessionUser) { return this.svc.segments(ws(u)); }

  @Post("segments")
  @Route({ auth: "user", permission: "ecl.review", out: SegmentOut, status: 201 })
  async createSegment(@Body() b: CreateSegmentDto, @CurrentUser() u: SessionUser) { return (await this.svc.createSegments(ws(u), [b]))[0]; }

  @Post("segments/batch")
  @Route({ auth: "user", permission: "ecl.review", out: z.array(SegmentOut), status: 201 })
  batchSegments(@Body() b: BatchSegmentsDto, @CurrentUser() u: SessionUser) { return this.svc.createSegments(ws(u), b.segments); }

  @Patch("segments/:id")
  @Route({ auth: "user", permission: "ecl.review", out: SegmentOut })
  updateSegment(@Param("id") id: string, @Body() b: UpdateSegmentDto, @CurrentUser() u: SessionUser) { return this.svc.updateSegment(ws(u), id, b); }

  @Delete("segments/:id")
  @Route({ auth: "user", permission: "ecl.review", out: Ok })
  deleteSegment(@Param("id") id: string, @CurrentUser() u: SessionUser) { return this.svc.deleteSegment(ws(u), id); }

  @Get("collateral-types")
  @Route({ auth: "user", permission: "ecl.view", out: z.array(CollateralOut) })
  collateral(@CurrentUser() u: SessionUser) { return this.svc.collateral(ws(u)); }

  @Post("collateral-types")
  @Route({ auth: "user", permission: "ecl.review", out: CollateralOut, status: 201 })
  async createCollateral(@Body() b: CreateCollateralDto, @CurrentUser() u: SessionUser) { return (await this.svc.createCollateral(ws(u), [b]))[0]; }

  @Post("collateral-types/batch")
  @Route({ auth: "user", permission: "ecl.review", out: z.array(CollateralOut), status: 201 })
  batchCollateral(@Body() b: BatchCollateralDto, @CurrentUser() u: SessionUser) { return this.svc.createCollateral(ws(u), b.items); }

  @Patch("collateral-types/:id")
  @Route({ auth: "user", permission: "ecl.review", out: CollateralOut })
  updateCollateral(@Param("id") id: string, @Body() b: UpdateCollateralDto, @CurrentUser() u: SessionUser) { return this.svc.updateCollateral(ws(u), id, b); }

  @Delete("collateral-types/:id")
  @Route({ auth: "user", permission: "ecl.review", out: Ok })
  deleteCollateral(@Param("id") id: string, @CurrentUser() u: SessionUser) { return this.svc.deleteCollateral(ws(u), id); }

  @Get("thresholds")
  @Route({ auth: "user", permission: "ecl.view", out: ThresholdsOut })
  thresholds(@CurrentUser() u: SessionUser) { return this.svc.thresholds(ws(u)); }

  @Put("thresholds")
  @Route({ auth: "user", permission: "ecl.review", out: ThresholdsOut })
  putThresholds(@Body() b: ThresholdsDto, @CurrentUser() u: SessionUser) { return this.svc.putThresholds(ws(u), b); }

  @Get("defaults")
  @Route({ auth: "user", permission: "ecl.view", out: DefaultsOut })
  defaults(@CurrentUser() u: SessionUser) { return this.svc.defaults(ws(u)); }

  @Put("defaults")
  @Route({ auth: "user", permission: "ecl.review", out: DefaultsOut })
  putDefaults(@Body() b: DefaultsDto, @CurrentUser() u: SessionUser) { return this.svc.putDefaults(ws(u), b); }

  @Get("templates")
  @Route({ auth: "user", permission: "ecl.view", out: z.array(TemplateOut) })
  templates(@CurrentUser() u: SessionUser) { return this.svc.templates(ws(u)); }

  @Get("templates/:kind/download")
  @Route({ auth: "user", permission: "ecl.view", out: Download })
  template(@Param("kind") kind: string, @CurrentUser() u: SessionUser) { return this.svc.templateDownload(ws(u), kind); }
}
