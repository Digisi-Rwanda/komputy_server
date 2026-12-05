import { Body, Controller, Get, Param, Post, Query } from "@nestjs/common";
import { CurrentUser } from "@/core/auth/decorators";
import type { SessionUser } from "@/core/http/context";
import { Route } from "@/core/http/route";
import { ws } from "../shared";
import { BundleDto, Download, Exports, ExportsQueryDto, ExportStatus, GenerateReportDto, Kinds, Queued } from "./ecl-reports.dto";
import { EclReportsService } from "./ecl-reports.service";

/** /api/ecl reports and downloads (owner: N2). Any ECL member may export (original: require_tenant_member). */
@Controller("ecl")
export class EclReportsController {
  constructor(private readonly svc: EclReportsService) {}

  @Get("reports/kinds")
  @Route({ auth: "user", permission: "ecl.view", out: Kinds })
  kinds() { return this.svc.kinds(); }

  @Get("reports/exports")
  @Route({ auth: "user", permission: "ecl.view", out: Exports })
  exports(@Query() q: ExportsQueryDto, @CurrentUser() u: SessionUser) { return this.svc.exports(ws(u), q.limit, q.cursor); }

  @Get("files/:fileId/download")
  @Route({ auth: "user", permission: "ecl.view", out: Download })
  file(@Param("fileId") fileId: string, @CurrentUser() u: SessionUser) { return this.svc.fileDownload(ws(u), fileId); }

  @Post("runs/:id/reports")
  @Route({ auth: "user", permission: "ecl.view", out: Queued, status: 202 })
  generate(@Param("id") id: string, @Body() b: GenerateReportDto, @CurrentUser() u: SessionUser) { return this.svc.generate(ws(u), id, b); }

  @Get("runs/:id/reports/:jobId")
  @Route({ auth: "user", permission: "ecl.view", out: ExportStatus })
  status(@Param("id") id: string, @Param("jobId") jobId: string, @CurrentUser() u: SessionUser) { return this.svc.status(ws(u), id, jobId); }

  @Post("runs/:id/bundle")
  @Route({ auth: "user", permission: "ecl.view", out: Queued, status: 202 })
  bundle(@Param("id") id: string, @Body() b: BundleDto, @CurrentUser() u: SessionUser) { return this.svc.bundle(ws(u), id, b.kind); }

  @Post("runs/:id/workbooks")
  @Route({ auth: "user", permission: "ecl.prepare", out: Queued, status: 202 })
  workbooks(@Param("id") id: string, @CurrentUser() u: SessionUser) { return this.svc.workbooks(ws(u), id); }

  @Get("runs/:id/outputs/:kind/download")
  @Route({ auth: "user", permission: "ecl.view", out: Download })
  artifact(@Param("id") id: string, @Param("kind") kind: string, @CurrentUser() u: SessionUser) { return this.svc.artifactDownload(ws(u), id, kind); }
}
