import { Body, Controller, Get, Param, Post, Req, Res } from "@nestjs/common";
import type { FastifyReply, FastifyRequest } from "fastify";
import { REFRESH_COOKIE } from "@/core/auth/cookies";
import { CurrentUser } from "@/core/auth/decorators";
import { TokenService } from "@/core/auth/tokens";
import type { SessionUser } from "@/core/http/context";
import { AppError } from "@/core/http/errors";
import { RawResponse } from "@/core/http/envelope";
import { Route } from "@/core/http/route";
import {
  AcceptInviteDto, EmailDto, InviteOut, JwksOut, MessageOut, MfaDto, NextOut, OkOut, ResetDto, SessionOut, SignInDto, SignInOut, SignOutDto, SignUpDto, StepUpDto, StepUpOut, SupportOut, TokenDto,
} from "./auth.dto";
import { AuthService } from "./auth.service";

type Reply = FastifyReply;
type Rq = FastifyRequest & { cookies?: Record<string, string | undefined> };

/** /api/auth: credentials, sessions, MFA challenge, verification, reset, invites (A1-A8). Cookies: komputy_access + komputy_refresh. */
@Controller("auth")
export class AuthController {
  constructor(private readonly svc: AuthService, private readonly tokens: TokenService) {}

  @Post("sign-up")
  @Route({ auth: "public", limit: "auth", out: NextOut })
  signUp(@Body() b: SignUpDto) { return this.svc.signUp(b); }

  @Post("sign-in")
  @Route({ auth: "public", limit: "auth", idempotent: false, out: SignInOut })
  signIn(@Body() b: SignInDto, @Res({ passthrough: true }) r: Reply) { return this.svc.signIn(r, b); }

  @Post("mfa/verify")
  @Route({ auth: "public", limit: "auth", idempotent: false, out: NextOut })
  mfa(@Body() b: MfaDto, @Res({ passthrough: true }) r: Reply) { return this.svc.verifyMfa(r, b); }

  @Post("verify-email")
  @Route({ auth: "public", limit: "auth", idempotent: false, out: NextOut })
  verify(@Body() b: TokenDto, @Res({ passthrough: true }) r: Reply) { return this.svc.verifyEmail(r, b.token); }

  @Post("verify-email/resend")
  @Route({ auth: "public", limit: "auth", idempotent: false, out: MessageOut })
  resend(@Body() b: EmailDto) { return this.svc.resendVerification(b.email); }

  @Post("forgot-password")
  @Route({ auth: "public", limit: "auth", idempotent: false, out: MessageOut })
  forgot(@Body() b: EmailDto) { return this.svc.forgot(b.email); }

  @Post("reset-password")
  @Route({ auth: "public", limit: "auth", idempotent: false, out: OkOut })
  reset(@Body() b: ResetDto) { return this.svc.reset(b); }

  @Post("refresh")
  @Route({ auth: "public", idempotent: false, supportOk: true, out: OkOut })
  refresh(@Req() q: Rq, @Res({ passthrough: true }) r: Reply) { return this.svc.refresh(r, q.cookies?.[REFRESH_COOKIE]); }

  @Post("sign-out")
  @Route({ auth: "public", idempotent: false, supportOk: true, out: NextOut })
  signOut(@Body() b: SignOutDto, @CurrentUser() u: SessionUser | null, @Res({ passthrough: true }) r: Reply) { return this.svc.signOut(r, u, b?.reason); }

  @Get("session")
  @Route({ auth: "user", out: SessionOut })
  session(@CurrentUser() u: SessionUser) { return this.svc.session(u); }

  @Post("step-up")
  @Route({ auth: "user", limit: "auth", idempotent: false, supportOk: true, out: StepUpOut })
  stepUp(@Body() b: StepUpDto, @CurrentUser() u: SessionUser) { return this.svc.stepUp(u, b); }

  @Get("jwks")
  @Route({ auth: "public", out: JwksOut })
  @RawResponse() // jose (web proxy.ts) needs a bare JWK Set, not the {success,data} envelope
  jwks() { return this.tokens.jwks(); }

  @Get("invites/:id")
  @Route({ auth: "public", out: InviteOut })
  invite(@Param("id") id: string) { return this.svc.invitePreview(id); }

  @Post("invites/:id/accept")
  @Route({ auth: "public", limit: "auth", out: NextOut })
  accept(@Param("id") id: string, @Body() b: AcceptInviteDto, @CurrentUser() u: SessionUser | null, @Res({ passthrough: true }) r: Reply) { return this.svc.acceptInvite(r, id, b, u); }

  /** PA9: staff open an approved support session (approve/deny/end live in the platform module). */
  @Post("support-sessions/:id/enter")
  @Route({ auth: "staff", idempotent: false, out: SupportOut })
  enterSupport(@Param("id") id: string, @CurrentUser() u: SessionUser, @Res({ passthrough: true }) r: Reply) { return this.svc.enterSupport(r, u, id); }

  @Post("support-sessions/exit")
  @Route({ auth: "user", idempotent: false, supportOk: true, out: NextOut })
  exitSupport(@CurrentUser() u: SessionUser, @Res({ passthrough: true }) r: Reply) { return this.svc.exitSupport(r, u); }

  /** SSO stub (A1 "Continue with SSO"): not configured for any workspace yet. */
  @Get("sso")
  @Route({ auth: "public", out: OkOut })
  sso(): never { throw new AppError(501, "sso_not_configured", "Single sign on isn't set up for your workspace. Sign in with email and password."); }
}
