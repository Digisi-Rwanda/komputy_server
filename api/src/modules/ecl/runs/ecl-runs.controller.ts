import { Body, Controller, Delete, Get, Param, Patch, Post, Query } from "@nestjs/common";
import { CurrentUser } from "@/core/auth/decorators";
import type { SessionUser } from "@/core/http/context";
import { Route } from "@/core/http/route";
import { RunView, ws } from "../shared";
import {
  AcceptOut, AcceptWarningsDto, CompleteUploadDto, ComputeOut, CreateRunDto, DuplicateDto, JobOut, ListRunsDto, Ok, PdPreviewOut, Quota, RerunDto, RunDetail, RunList,
  StartUploadDto, UpdateRunDto, UploadOut, UploadPlan, ValidateQueryDto,
} from "./ecl-runs.dto";
import { EclRunsService } from "./ecl-runs.service";
import { z } from "zod";

const Download = z.object({ url: z.string(), expiresAt: z.string() });

/** /api/ecl/runs (owner: N2). */
@Controller("ecl/runs")
export class EclRunsController {
  constructor(private readonly svc: EclRunsService) {}

  @Get()
  @Route({ auth: "user", permission: "ecl.view", out: RunList })
  list(@Query() q: ListRunsDto, @CurrentUser() u: SessionUser) { return this.svc.list(ws(u), q); }

  @Get("quota")
  @Route({ auth: "user", permission: "ecl.view", out: Quota })
  quota(@CurrentUser() u: SessionUser) { return this.svc.quota(ws(u)); }

  @Post()
  @Route({ auth: "user", permission: "ecl.prepare", out: RunView, status: 201 })
  create(@Body() b: CreateRunDto, @CurrentUser() u: SessionUser) { return this.svc.create(ws(u), b); }

  @Get(":id")
  @Route({ auth: "user", permission: "ecl.view", out: RunDetail })
  detail(@Param("id") id: string, @CurrentUser() u: SessionUser) { return this.svc.detail(ws(u), id); }

  @Patch(":id")
  @Route({ auth: "user", permission: "ecl.prepare", out: RunView })
  update(@Param("id") id: string, @Body() b: UpdateRunDto, @CurrentUser() u: SessionUser) { return this.svc.update(ws(u), id, b); }

  @Delete(":id")
  @Route({ auth: "user", permission: "workspace.update", out: Ok })
  remove(@Param("id") id: string, @CurrentUser() u: SessionUser) { return this.svc.remove(ws(u), id); }

  @Post(":id/duplicate")
  @Route({ auth: "user", permission: "ecl.prepare", out: RunView, status: 201 })
  duplicate(@Param("id") id: string, @Body() b: DuplicateDto, @CurrentUser() u: SessionUser) { return this.svc.duplicate(ws(u), id, b.name); }

  @Post(":id/rerun")
  @Route({ auth: "user", permission: "ecl.prepare", out: RunView, status: 201 })
  rerun(@Param("id") id: string, @Body() b: RerunDto, @CurrentUser() u: SessionUser) { return this.svc.rerun(ws(u), id, b.name); }

  @Post(":id/uploads")
  @Route({ auth: "user", permission: "ecl.prepare", out: UploadPlan, status: 201 })
  startUpload(@Param("id") id: string, @Body() b: StartUploadDto, @CurrentUser() u: SessionUser) { return this.svc.startUpload(ws(u), id, b); }

  @Post(":id/uploads/complete")
  @Route({ auth: "user", permission: "ecl.prepare", out: UploadOut, status: 201 })
  completeUpload(@Param("id") id: string, @Body() b: CompleteUploadDto, @CurrentUser() u: SessionUser) { return this.svc.completeUpload(ws(u), id, b); }

  @Delete(":id/uploads/:uploadId")
  @Route({ auth: "user", permission: "ecl.prepare", out: Ok })
  deleteUpload(@Param("id") id: string, @Param("uploadId") uploadId: string, @CurrentUser() u: SessionUser) { return this.svc.deleteUpload(ws(u), id, uploadId); }

  @Get(":id/uploads/:uploadId/download")
  @Route({ auth: "user", permission: "ecl.view", out: Download })
  inputDownload(@Param("id") id: string, @Param("uploadId") uploadId: string, @CurrentUser() u: SessionUser) { return this.svc.inputDownload(ws(u), id, uploadId); }

  @Post(":id/validate")
  @Route({ auth: "user", permission: "ecl.prepare", out: JobOut, status: 202 })
  validate(@Param("id") id: string, @Query() q: ValidateQueryDto, @CurrentUser() u: SessionUser) { return this.svc.validate(ws(u), id, q.scope); }

  @Get(":id/validation-jobs/:jobId")
  @Route({ auth: "user", permission: "ecl.view", out: JobOut })
  job(@Param("id") id: string, @Param("jobId") jobId: string, @CurrentUser() u: SessionUser) { return this.svc.job(ws(u), id, jobId); }

  @Post(":id/accept-warnings")
  @Route({ auth: "user", permission: "ecl.prepare", out: AcceptOut })
  accept(@Param("id") id: string, @Body() b: AcceptWarningsDto, @CurrentUser() u: SessionUser) { return this.svc.acceptWarnings(ws(u), id, b.kind, b.comment); }

  @Post(":id/pd-preview")
  @Route({ auth: "user", permission: "ecl.prepare", out: Ok, status: 202 })
  pdPreview(@Param("id") id: string, @CurrentUser() u: SessionUser) { return this.svc.pdPreview(ws(u), id); }

  @Get(":id/pd-preview")
  @Route({ auth: "user", permission: "ecl.view", out: PdPreviewOut })
  pdPreviewRead(@Param("id") id: string, @CurrentUser() u: SessionUser) { return this.svc.pdPreviewRead(ws(u), id); }

  @Post(":id/compute")
  @Route({ auth: "user", permission: "ecl.prepare", out: ComputeOut, status: 202 })
  compute(@Param("id") id: string, @CurrentUser() u: SessionUser) { return this.svc.compute(ws(u), id); }

  @Post(":id/compute/cancel")
  @Route({ auth: "user", permission: "ecl.prepare", out: ComputeOut })
  cancel(@Param("id") id: string, @CurrentUser() u: SessionUser) { return this.svc.cancel(ws(u), id); }
}
