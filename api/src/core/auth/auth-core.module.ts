import { Global, Module } from "@nestjs/common";
import { APP_GUARD } from "@nestjs/core";
import { CookieService } from "./cookies";
import { AuthGuard, CsrfGuard, StaffGuard, ThrottleGuard } from "./guards";
import { PasswordService } from "./password";
import { TokenService } from "./tokens";
import { TotpService } from "./totp";

/** Guard order: throttle → CSRF → auth/permission/step-up → staff. */
@Global()
@Module({
  providers: [
    PasswordService, TokenService, CookieService, TotpService,
    { provide: APP_GUARD, useClass: ThrottleGuard },
    { provide: APP_GUARD, useClass: CsrfGuard },
    { provide: APP_GUARD, useClass: AuthGuard },
    { provide: APP_GUARD, useClass: StaffGuard },
  ],
  exports: [PasswordService, TokenService, CookieService, TotpService],
})
export class AuthCoreModule {}
