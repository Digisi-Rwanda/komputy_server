import { Body, Controller, Get, Param, Patch, Post, Put, Query } from "@nestjs/common";
import { CurrentUser } from "@/core/auth/decorators";
import type { SessionUser } from "@/core/http/context";
import { Route } from "@/core/http/route";
import {
  BatchesOut, BatchOut, CompleteAllDto, CreatedOut, CreateDto, DownloadOut, DraftOut, FieldsOut, FileOut, ItemOut, MappingDto, PatchItemDto, PresetsOut, SettingsDto, SettingsOut,
} from "./leases-intake.dto";
import { LeasesIntakeService } from "./leases-intake.service";

/** /api/leases/intake (LEASE_INTAKE_API.md): spreadsheet import and contract upload into draft leases. */
@Controller("leases/intake")
export class LeasesIntakeController {
  constructor(private readonly svc: LeasesIntakeService) {}

  @Get()
  @Route({ auth: "user", permission: "leases.view", out: BatchesOut })
  list(@CurrentUser() u: SessionUser) { return this.svc.list(u); }

  @Get("settings")
  @Route({ auth: "user", permission: "leases.view", out: SettingsOut })
  settings(@CurrentUser() u: SessionUser) { return this.svc.settings(u); }

  @Put("settings")
  @Route({ auth: "user", permission: "leases.view", out: SettingsOut })
  putSettings(@Body() b: SettingsDto, @CurrentUser() u: SessionUser) { return this.svc.putSettings(u, b); }

  @Get("fields")
  @Route({ auth: "user", permission: "leases.view", out: FieldsOut })
  fields() { return this.svc.fields(); }

  @Get("presets")
  @Route({ auth: "user", permission: "leases.view", out: PresetsOut })
  presets(@CurrentUser() u: SessionUser) { return this.svc.presets(u); }

  @Get("template")
  @Route({ auth: "user", permission: "leases.view", out: DownloadOut })
  template(@Query("v") v: string | undefined, @CurrentUser() u: SessionUser) { return this.svc.template(u, v); }

  @Get("summary-form")
  @Route({ auth: "user", permission: "leases.view", out: DownloadOut })
  summaryForm(@CurrentUser() u: SessionUser) { return this.svc.summaryForm(u); }

  @Post()
  @Route({ auth: "user", permission: "leases.prepare", out: CreatedOut, status: 201 })
  create(@Body() b: CreateDto, @CurrentUser() u: SessionUser) { return this.svc.create(u, b); }

  @Get(":code")
  @Route({ auth: "user", permission: "leases.view", out: BatchOut })
  get(@Param("code") code: string, @CurrentUser() u: SessionUser) { return this.svc.get(u, code); }

  @Post(":code/complete")
  @Route({ auth: "user", permission: "leases.prepare", out: BatchOut })
  complete(@Param("code") code: string, @Body() b: CompleteAllDto, @CurrentUser() u: SessionUser) { return this.svc.complete(u, code, b); }

  @Put(":code/mapping")
  @Route({ auth: "user", permission: "leases.prepare", out: BatchOut })
  mapping(@Param("code") code: string, @Body() b: MappingDto, @CurrentUser() u: SessionUser) { return this.svc.setMapping(u, code, b); }

  @Get(":code/items/:id/file")
  @Route({ auth: "user", permission: "leases.view", out: FileOut })
  file(@Param("code") code: string, @Param("id") id: string, @CurrentUser() u: SessionUser) { return this.svc.itemFile(u, code, id); }

  @Patch(":code/items/:id")
  @Route({ auth: "user", permission: "leases.prepare", out: ItemOut })
  patch(@Param("code") code: string, @Param("id") id: string, @Body() b: PatchItemDto, @CurrentUser() u: SessionUser) { return this.svc.patchItem(u, code, id, b); }

  @Post(":code/items/:id/approve")
  @Route({ auth: "user", permission: "leases.prepare", out: ItemOut })
  approve(@Param("code") code: string, @Param("id") id: string, @CurrentUser() u: SessionUser) { return this.svc.approve(u, code, id); }

  @Post(":code/items/:id/draft")
  @Route({ auth: "user", permission: "leases.prepare", out: DraftOut })
  draft(@Param("code") code: string, @Param("id") id: string, @CurrentUser() u: SessionUser) { return this.svc.draft(u, code, id); }

  @Post(":code/approve-ready")
  @Route({ auth: "user", permission: "leases.prepare", out: BatchOut })
  approveReady(@Param("code") code: string, @CurrentUser() u: SessionUser) { return this.svc.approveReady(u, code); }

  @Post(":code/commit")
  @Route({ auth: "user", permission: "leases.prepare", out: BatchOut })
  commit(@Param("code") code: string, @CurrentUser() u: SessionUser) { return this.svc.commit(u, code); }

  @Post(":code/cancel")
  @Route({ auth: "user", permission: "leases.prepare", out: BatchOut })
  cancel(@Param("code") code: string, @CurrentUser() u: SessionUser) { return this.svc.cancel(u, code); }
}
