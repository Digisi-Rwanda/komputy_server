import { Controller, Post } from "@nestjs/common";
import { CurrentUser } from "@/core/auth/decorators";
import type { SessionUser } from "@/core/http/context";
import { Route } from "@/core/http/route";
import { RunView, ws } from "../shared";
import { EclSampleService } from "./ecl-sample.service";

/** /api/ecl/sample (owner: N2). */
@Controller("ecl/sample")
export class EclSampleController {
  constructor(private readonly svc: EclSampleService) {}

  @Post()
  @Route({ auth: "user", permission: "ecl.prepare", out: RunView, status: 201 })
  create(@CurrentUser() u: SessionUser) { return this.svc.create(ws(u)); }
}
