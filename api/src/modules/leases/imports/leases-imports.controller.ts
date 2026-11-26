import { Body, Controller, Get, Param, Post, Put } from "@nestjs/common";
import { CurrentUser } from "@/core/auth/decorators";
import type { SessionUser } from "@/core/http/context";
import { dto } from "@/core/http/dto";
import { Route } from "@/core/http/route";
import { CompleteIn, UploadIn } from "../common";
import { Batch, BatchesOut, CreatedImportOut, DownloadOut, FieldsOut, ImportSubmitDto, MappingDto, OkOut, SubmittedOut } from "./leases-imports.dto";
import { LeasesImportsService } from "./leases-imports.service";

class UploadDto extends dto(UploadIn) {}
class CompleteDto extends dto(CompleteIn) {}

/** /api/leases/imports (owner: N3). Every handler uses @Route({...}). */
@Controller("leases/imports")
export class LeasesImportsController {
  constructor(private readonly svc: LeasesImportsService) {}

  @Get()
  @Route({ auth: "user", permission: "leases.view", out: BatchesOut })
  list(@CurrentUser() u: SessionUser) { return this.svc.list(u); }

  @Get("fields")
  @Route({ auth: "user", permission: "leases.view", out: FieldsOut })
  fields() { return this.svc.fields(); }

  @Get("template")
  @Route({ auth: "user", permission: "leases.view", out: DownloadOut })
  template(@CurrentUser() u: SessionUser) { return this.svc.template(u); }

  @Post()
  @Route({ auth: "user", permission: "leases.prepare", out: CreatedImportOut, status: 201 })
  create(@Body() b: UploadDto, @CurrentUser() u: SessionUser) { return this.svc.create(u, b); }

  @Get(":code")
  @Route({ auth: "user", permission: "leases.view", out: Batch })
  get(@Param("code") code: string, @CurrentUser() u: SessionUser) { return this.svc.get(u, code); }

  @Get(":code/errors")
  @Route({ auth: "user", permission: "leases.view", out: DownloadOut })
  errors(@Param("code") code: string, @CurrentUser() u: SessionUser) { return this.svc.errorsCsv(u, code); }

  @Post(":code/complete")
  @Route({ auth: "user", permission: "leases.prepare", out: OkOut })
  complete(@Param("code") code: string, @Body() b: CompleteDto, @CurrentUser() u: SessionUser) { return this.svc.complete(u, code, b); }

  @Put(":code/mapping")
  @Route({ auth: "user", permission: "leases.prepare", out: OkOut })
  mapping(@Param("code") code: string, @Body() b: MappingDto, @CurrentUser() u: SessionUser) { return this.svc.setMapping(u, code, b.mapping); }

  @Post(":code/accept-warnings")
  @Route({ auth: "user", permission: "leases.prepare", out: OkOut })
  accept(@Param("code") code: string, @CurrentUser() u: SessionUser) { return this.svc.acceptWarnings(u, code); }

  @Post(":code/commit")
  @Route({ auth: "user", permission: "leases.prepare", out: OkOut })
  commit(@Param("code") code: string, @CurrentUser() u: SessionUser) { return this.svc.commit(u, code); }

  @Post(":code/retry")
  @Route({ auth: "user", permission: "leases.prepare", out: OkOut })
  retry(@Param("code") code: string, @CurrentUser() u: SessionUser) { return this.svc.retry(u, code); }

  @Post(":code/cancel")
  @Route({ auth: "user", permission: "leases.prepare", out: OkOut })
  cancel(@Param("code") code: string, @CurrentUser() u: SessionUser) { return this.svc.cancel(u, code); }

  @Post(":code/submit")
  @Route({ auth: "user", permission: "leases.prepare", out: SubmittedOut })
  submit(@Param("code") code: string, @Body() b: ImportSubmitDto, @CurrentUser() u: SessionUser) { return this.svc.submitAll(u, code, b.approverId); }
}
