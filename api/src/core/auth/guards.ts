import { Inject, Injectable, type CanActivate, type ExecutionContext } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import type { FastifyRequest } from "fastify";
import type IORedis from "ioredis";
import { ClsService } from "nestjs-cls";
import { can, type Action, type StaffRole } from "@/domain/auth/policy";
import { ENV, type Env } from "../config/env";
import type { RequestStore, SessionUser } from "../http/context";
import { AppError, forbidden, rateLimited, unauthenticated } from "../http/errors";
import { REDIS } from "../queue/redis";
import { ACCESS_COOKIE } from "./cookies";
import { LIMIT, LIMITS, NO_CSRF, PERMIT, PUBLIC, STAFF, STEP_UP, SUPPORT_OK, type LimitName } from "./decorators";
import { principalOf } from "./principal";
import { TokenService } from "./tokens";

type Req = FastifyRequest & { user?: SessionUser };
const SAFE = new Set(["GET", "HEAD", "OPTIONS"]);
const meta = <T>(r: Reflector, key: string, ctx: ExecutionContext) => r.getAllAndOverride<T | undefined>(key, [ctx.getHandler(), ctx.getClass()]);

/** Fixed-window counter in Redis per (limit, user or ip, route). Global default: `read` on GET, `write` otherwise. */
@Injectable()
export class ThrottleGuard implements CanActivate {
  constructor(private readonly reflector: Reflector, @Inject(REDIS) private readonly redis: IORedis) {}
  async canActivate(ctx: ExecutionContext) {
    if (ctx.getType() !== "http") return true;
    const req = ctx.switchToHttp().getRequest<Req>();
    const name = meta<LimitName>(this.reflector, LIMIT, ctx) ?? (SAFE.has(req.method) ? "read" : "write");
    const { limit, windowS } = LIMITS[name];
    const window = Math.floor(Date.now() / 1000 / windowS);
    const key = `rl:${name}:${req.ip}:${req.routeOptions?.url ?? req.url}:${window}`;
    const n = await this.redis.multi().incr(key).expire(key, windowS).exec().then((r) => Number(r?.[0]?.[1] ?? 0), () => 0); // fail open if Redis is down
    if (n > limit) throw rateLimited();
    return true;
  }
}

/** Cookie auth + SameSite=Lax still needs an Origin check on state-changing requests. */
@Injectable()
export class CsrfGuard implements CanActivate {
  private readonly allowed: Set<string>;
  constructor(private readonly reflector: Reflector, @Inject(ENV) env: Env) {
    this.allowed = new Set(env.WEB_ORIGIN.split(",").map((o) => o.trim()));
  }
  canActivate(ctx: ExecutionContext) {
    if (ctx.getType() !== "http") return true;
    const req = ctx.switchToHttp().getRequest<Req>();
    if (SAFE.has(req.method) || meta<boolean>(this.reflector, NO_CSRF, ctx)) return true;
    // Browsers never attach Authorization cross-site on their own, so bearer-only calls are not CSRF-able.
    if (req.headers.authorization?.startsWith("Bearer ") && !req.headers.cookie) return true;
    const src = req.headers.origin ?? req.headers.referer;
    let origin: string | null = null;
    try { origin = src ? new URL(src).origin : null; } catch { /* malformed: reject */ }
    if (!origin || !this.allowed.has(origin)) throw new AppError(403, "csrf", "Cross-site request blocked");
    return true;
  }
}

/** Reads the access JWT (Bearer or cookie), then @Public / @Permit / @StepUp / support-session read-only. */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(private readonly reflector: Reflector, private readonly tokens: TokenService, private readonly cls: ClsService<RequestStore>) {}

  async canActivate(ctx: ExecutionContext) {
    if (ctx.getType() !== "http") return true;
    const req = ctx.switchToHttp().getRequest<Req & { cookies?: Record<string, string | undefined> }>();
    const token = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1] ?? req.cookies?.[ACCESS_COOKIE];
    const user = token ? await this.tokens.verifyAccess(token).catch(() => null) : null;
    req.user = user ?? undefined;
    this.cls.set("user", user);

    if (!user) {
      if (meta<boolean>(this.reflector, PUBLIC, ctx)) return true;
      throw unauthenticated();
    }
    if (user.act && !SAFE.has(req.method) && !meta<boolean>(this.reflector, SUPPORT_OK, ctx))
      throw new AppError(403, "support_read_only", "Support sessions are read-only.");
    const actions = meta<Action[]>(this.reflector, PERMIT, ctx);
    if (actions?.length && !actions.some((a) => can(principalOf(user), a))) throw forbidden();
    if (meta<boolean>(this.reflector, STEP_UP, ctx)) {
      const raw = req.headers["x-step-up-token"];
      if (typeof raw !== "string" || !(await this.tokens.verifyStepUp(raw, user))) throw new AppError(401, "step_up_required", "Confirm it's you to continue");
    }
    return true;
  }
}

/** @Staff(...roles): platform console routes. Runs after AuthGuard. */
@Injectable()
export class StaffGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}
  canActivate(ctx: ExecutionContext) {
    if (ctx.getType() !== "http") return true;
    const roles = meta<StaffRole[]>(this.reflector, STAFF, ctx);
    if (!roles) return true;
    const staff = ctx.switchToHttp().getRequest<Req>().user?.staff;
    if (!staff || (roles.length && !roles.includes(staff))) throw forbidden();
    return true;
  }
}
