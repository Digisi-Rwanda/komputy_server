// @Route({...}): one decorator per endpoint: auth, permission, staff, step-up, rate limit, idempotency, audit, output schema.
import { applyDecorators, type CallHandler, type ExecutionContext, HttpCode, Injectable, type NestInterceptor, SetMetadata, UseInterceptors } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { ApiResponse } from "@nestjs/swagger";
import type { FastifyRequest } from "fastify";
import { concatMap, defer, from, type Observable } from "rxjs";
import { z } from "zod";
import type { Action, StaffRole } from "@/domain/auth/policy";
import { Limit, Permit, Public, Staff, StepUp, SupportOk, type LimitName } from "../auth/decorators";
import { AuditService } from "../db/audit";
import { IdempotencyInterceptor } from "../db/idempotency";
import { TxService } from "../db/tx";
import type { SessionUser } from "./context";

export type RouteOpts = {
  /** "public" = no session needed; "user" = signed in; "staff" = platform staff (optionally `staff: [...]`). */
  auth: "public" | "user" | "staff";
  /** policy.ts actions; passes when ANY is allowed for the caller. */
  permission?: Action | Action[];
  staff?: StaffRole[];
  stepUp?: boolean;
  limit?: LimitName;
  /** Default: true for POST/PUT/PATCH/DELETE (Idempotency-Key required). Set false for sign-in/refresh style routes. */
  idempotent?: boolean;
  /** Writes allowed while a support session is active. */
  supportOk?: boolean;
  /** Output schema: unknown keys are stripped so fields a role may not see never leave the server; also the OpenAPI type. */
  out?: z.ZodType;
  /** Audit action recorded after success, e.g. "ecl.run.create"; entity id = :id param or result.id. */
  audit?: string;
  status?: number;
};

const ROUTE = "komputy:route";
const SAFE = new Set(["GET", "HEAD", "OPTIONS"]);

export const Route = (o: RouteOpts) =>
  applyDecorators(
    SetMetadata(ROUTE, o),
    UseInterceptors(RouteInterceptor),
    ...(o.auth === "public" ? [Public()] : []),
    ...(o.auth === "staff" ? [Staff(...(o.staff ?? []))] : []),
    ...(o.permission ? [Permit(...([] as Action[]).concat(o.permission))] : []),
    ...(o.stepUp ? [StepUp()] : []),
    ...(o.limit ? [Limit(o.limit)] : []),
    ...(o.supportOk ? [SupportOk()] : []),
    ...(o.status ? [HttpCode(o.status)] : []),
    ApiResponse({ status: o.status ?? 200, schema: envelope(o.out) as never }),
  );

// OpenAPI only: EnvelopeInterceptor wraps every success body in this shape.
const envelope = (out?: z.ZodType) => ({
  type: "object",
  required: ["success", "message", "errorType", "data"],
  properties: {
    success: { type: "boolean" }, message: { type: "string" }, errorType: { type: "string", nullable: true },
    data: out ? z.toJSONSchema(out, { io: "output", unrepresentable: "any", target: "openapi-3.0" }) : {},
  },
});

@Injectable()
export class RouteInterceptor implements NestInterceptor {
  constructor(private readonly reflector: Reflector, private readonly tx: TxService, private readonly audit: AuditService, private readonly idem: IdempotencyInterceptor) {}

  intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    const o = this.reflector.get<RouteOpts>(ROUTE, ctx.getHandler());
    const req = ctx.switchToHttp().getRequest<FastifyRequest & { user?: SessionUser; params: Record<string, string> }>();
    const run: CallHandler = { handle: () => next.handle().pipe(concatMap((res) => from(this.after(o, req, res)))) };
    return (o.idempotent ?? !SAFE.has(req.method)) ? defer(() => this.idem.intercept(ctx, run)) : run.handle();
  }

  private async after(o: RouteOpts, req: { params: Record<string, string> }, res: unknown) {
    const out = o.out ? o.out.parse(res) : res;
    if (o.audit) {
      const id = req.params?.id ?? (out as { id?: string } | null)?.id ?? null;
      // shortcut: committed after the handler's own tx (not atomic with it); money/workflow paths call AuditService.record in-tx.
      await this.tx.run((t) => this.audit.record(t, { action: o.audit!, entity: o.audit!.split(".").slice(0, -1).join(".") || o.audit!, entityId: id, after: out }));
    }
    return out;
  }
}
