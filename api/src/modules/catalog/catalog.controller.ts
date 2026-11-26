import { Controller, Get } from "@nestjs/common";
import { Route } from "@/core/http/route";
import { CatalogOut, PlansOut, ServicesOut } from "./catalog.dto";
import { CatalogService, SERVICES } from "./catalog.service";

/** /api/catalog: services, packages and trial defaults as published by Komputy staff (public: pricing page + sign up). */
@Controller("catalog")
export class CatalogController {
  constructor(private readonly svc: CatalogService) {}

  @Get()
  @Route({ auth: "public", out: CatalogOut })
  get() { return this.svc.get(); }

  @Get("services")
  @Route({ auth: "public", out: ServicesOut })
  services() { return SERVICES.map((s) => ({ ...s })); }

  @Get("plans")
  @Route({ auth: "public", out: PlansOut })
  plans() { return this.svc.plans(); }
}
