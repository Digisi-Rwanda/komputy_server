import { Inject, Injectable } from "@nestjs/common";
import type { FastifyReply } from "fastify";
import { ENV, type Env } from "../config/env";
import { ACCESS_TTL_S, REFRESH_TTL_S } from "./tokens";

export const ACCESS_COOKIE = "komputy_access";
export const REFRESH_COOKIE = "komputy_refresh";
export const REFRESH_PATH = "/api/auth";

@Injectable()
export class CookieService {
  private readonly secure: boolean;
  constructor(@Inject(ENV) env: Env) { this.secure = env.NODE_ENV === "production"; }

  set(reply: FastifyReply, access: string, refresh?: string) {
    const base = { httpOnly: true, secure: this.secure, sameSite: "lax" } as const;
    reply.setCookie(ACCESS_COOKIE, access, { ...base, path: "/", maxAge: ACCESS_TTL_S });
    if (refresh) reply.setCookie(REFRESH_COOKIE, refresh, { ...base, path: REFRESH_PATH, maxAge: REFRESH_TTL_S });
  }

  clear(reply: FastifyReply) {
    reply.clearCookie(ACCESS_COOKIE, { path: "/" });
    reply.clearCookie(REFRESH_COOKIE, { path: REFRESH_PATH });
  }
}
