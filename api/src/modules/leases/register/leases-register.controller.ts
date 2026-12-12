import { Body, Controller, Delete, Get, Param, Patch, Post, Put, Query } from "@nestjs/common";
import { CurrentUser } from "@/core/auth/decorators";
import type { SessionUser } from "@/core/http/context";
import { dto } from "@/core/http/dto";
import { Route } from "@/core/http/route";
import { CompleteIn, UploadIn, UploadOut } from "../common";
import {
  AddEventDto, AuditOut, BulkSubmitDto, BulkSubmitOut, ClassificationOut, ClassifyDto, PreviewOut, CalcOut, CounterpartiesOut, CounterpartyDto, CreatedOut, CreateDto, DecisionDto, DocOut, DupOut, EventDto, IdOut, LeaseOut, ListOut, ListQueryDto, OkOut, PatchDto,
  RateOut, RateOverrideDto, RateQueryDto, RevDto, RevOut, ScheduleOut, SubmitDto, UrlOut, VersionsOut, ViewDto, ViewsOut, CpiOut, CpiDto } from "./leases-register.dto";
import { LeasesRegisterService } from "./leases-register.service";

class UploadDto extends dto(UploadIn) {}
class CompleteDto extends dto(CompleteIn) {}

/** /api/leases/register (owner: N3). Every handler uses @Route({...}). */
@Controller("leases/register")
export class LeasesRegisterController {
  constructor(private readonly svc: LeasesRegisterService) {}

  @Get()
  @Route({ auth: "user", permission: "leases.view", out: ListOut })
  list(@Query() q: ListQueryDto, @CurrentUser() u: SessionUser) { return this.svc.list(u, q); }

  @Get("views")
  @Route({ auth: "user", permission: "leases.view", out: ViewsOut })
  views(@CurrentUser() u: SessionUser) { return this.svc.views(u); }

  @Post("views")
  @Route({ auth: "user", permission: "leases.view", out: IdOut, status: 201 })
  saveView(@Body() b: ViewDto, @CurrentUser() u: SessionUser) { return this.svc.saveView(u, b.name, b.query, b.shared); }

  @Delete("views/:viewId")
  @Route({ auth: "user", permission: "leases.view", out: OkOut })
  deleteView(@Param("viewId") id: string, @CurrentUser() u: SessionUser) { return this.svc.deleteView(u, id); }

  @Get("counterparties")
  @Route({ auth: "user", permission: "leases.view", out: CounterpartiesOut })
  counterparties(@CurrentUser() u: SessionUser) { return this.svc.counterparties(u); }

  @Post("counterparties")
  @Route({ auth: "user", permission: "leases.prepare", out: IdOut, status: 201 })
  addCounterparty(@Body() b: CounterpartyDto, @CurrentUser() u: SessionUser) { return this.svc.addCounterparty(u, b.name, b.vendorRef); }

  @Get("cpi")
  @Route({ auth: "user", permission: "leases.view", out: CpiOut })
  cpi(@CurrentUser() u: SessionUser) { return this.svc.cpiLeases(u); }

  @Post("cpi")
  @Route({ auth: "user", permission: "leases.prepare", out: BulkSubmitOut })
  cpiUpdate(@Body() b: CpiDto, @CurrentUser() u: SessionUser) { return this.svc.cpiUpdate(u, b); }

  @Post("submit")
  @Route({ auth: "user", permission: "leases.prepare", out: BulkSubmitOut })
  bulkSubmit(@Body() b: BulkSubmitDto, @CurrentUser() u: SessionUser) { return this.svc.bulkSubmit(u, b.items, b.approverId, b.note); }

  @Post()
  @Route({ auth: "user", permission: "leases.prepare", out: CreatedOut, status: 201 })
  create(@Body() b: CreateDto, @CurrentUser() u: SessionUser) { return this.svc.create(u, b); }

  @Get(":id")
  @Route({ auth: "user", permission: "leases.view", out: LeaseOut })
  get(@Param("id") id: string, @CurrentUser() u: SessionUser) { return this.svc.get(u, id); }

  @Get(":id/classification")
  @Route({ auth: "user", permission: "leases.view", out: ClassificationOut })
  classification(@Param("id") id: string, @CurrentUser() u: SessionUser) { return this.svc.classification(u, id); }

  @Put(":id/classification")
  @Route({ auth: "user", permission: "leases.review", out: OkOut })
  classify(@Param("id") id: string, @Body() b: ClassifyDto, @CurrentUser() u: SessionUser) { return this.svc.classify(u, id, b); }

  @Patch(":id")
  @Route({ auth: "user", permission: "leases.prepare", out: RevOut })
  update(@Param("id") id: string, @Body() b: PatchDto, @CurrentUser() u: SessionUser) { return this.svc.update(u, id, b); }

  @Delete(":id/draft")
  @Route({ auth: "user", permission: "leases.prepare", out: OkOut })
  discard(@Param("id") id: string, @CurrentUser() u: SessionUser) { return this.svc.discard(u, id); }

  @Get(":id/versions")
  @Route({ auth: "user", permission: "leases.view", out: VersionsOut })
  versions(@Param("id") id: string, @CurrentUser() u: SessionUser) { return this.svc.versions(u, id); }

  @Get(":id/schedule")
  @Route({ auth: "user", permission: "leases.view", out: ScheduleOut })
  schedule(@Param("id") id: string, @CurrentUser() u: SessionUser) { return this.svc.schedule(u, id); }

  @Get(":id/audit")
  @Route({ auth: "user", permission: "leases.view", out: AuditOut })
  audit(@Param("id") id: string, @CurrentUser() u: SessionUser) { return this.svc.leaseAudit(u, id); }

  @Post(":id/calculate")
  @Route({ auth: "user", permission: "leases.prepare", out: CalcOut })
  calculate(@Param("id") id: string, @Body() b: RevDto, @CurrentUser() u: SessionUser) { return this.svc.calculate(u, id, b.rev); }

  @Get(":id/duplicates")
  @Route({ auth: "user", permission: "leases.view", out: DupOut })
  duplicates(@Param("id") id: string, @CurrentUser() u: SessionUser) { return this.svc.duplicates(u, id); }

  @Get(":id/rate")
  @Route({ auth: "user", permission: "leases.view", out: RateOut })
  rate(@Param("id") id: string, @Query() q: RateQueryDto, @CurrentUser() u: SessionUser) { return this.svc.suggestedRate(u, id, q.start, q.end); }

  @Post(":id/rate-override")
  @Route({ auth: "user", permission: "leases.prepare", out: RevOut })
  rateOverride(@Param("id") id: string, @Body() b: RateOverrideDto, @CurrentUser() u: SessionUser) { return this.svc.rateOverride(u, id, b); }

  @Post(":id/submit")
  @Route({ auth: "user", permission: "leases.prepare", out: RevOut })
  submit(@Param("id") id: string, @Body() b: SubmitDto, @CurrentUser() u: SessionUser) { return this.svc.submit(u, id, b.rev, b.approverId, b.note); }

  @Post(":id/withdraw")
  @Route({ auth: "user", permission: "leases.prepare", out: RevOut })
  withdraw(@Param("id") id: string, @Body() b: RevDto, @CurrentUser() u: SessionUser) { return this.svc.withdraw(u, id, b.rev); }

  @Post(":id/decision")
  @Route({ auth: "user", permission: "leases.review", out: RevOut })
  decide(@Param("id") id: string, @Body() b: DecisionDto, @CurrentUser() u: SessionUser) { return this.svc.decide(u, id, b.rev, b.approve, b.text, b.field); }

  @Post(":id/events/preview")
  @Route({ auth: "user", permission: "leases.prepare", out: PreviewOut })
  previewEvent(@Param("id") id: string, @Body() b: EventDto, @CurrentUser() u: SessionUser) { return this.svc.previewEvent(u, id, b); }

  @Post(":id/events")
  @Route({ auth: "user", permission: "leases.prepare", out: RevOut, status: 201 })
  addEvent(@Param("id") id: string, @Body() b: AddEventDto, @CurrentUser() u: SessionUser) { const { approverId, ...ev } = b; return this.svc.addEvent(u, id, ev, approverId); }

  @Post(":id/documents")
  @Route({ auth: "user", permission: "leases.prepare", out: UploadOut, status: 201 })
  presignDoc(@Param("id") id: string, @Body() b: UploadDto, @CurrentUser() u: SessionUser) { return this.svc.presignDoc(u, id, b); }

  @Post(":id/documents/complete")
  @Route({ auth: "user", permission: "leases.prepare", out: DocOut })
  completeDoc(@Param("id") id: string, @Body() b: CompleteDto, @CurrentUser() u: SessionUser) { return this.svc.completeDoc(u, id, b); }

  @Get(":id/documents/:docId/url")
  @Route({ auth: "user", permission: "leases.view", out: UrlOut })
  docUrl(@Param("id") id: string, @Param("docId") docId: string, @CurrentUser() u: SessionUser) { return this.svc.docUrl(u, id, docId); }

  @Delete(":id/documents/:docId")
  @Route({ auth: "user", permission: "leases.prepare", out: RevOut })
  deleteDoc(@Param("id") id: string, @Param("docId") docId: string, @CurrentUser() u: SessionUser) { return this.svc.deleteDoc(u, id, docId); }
}
