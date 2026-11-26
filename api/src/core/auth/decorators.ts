import { SetMetadata, createParamDecorator, type ExecutionContext } from "@nestjs/common";
import type { Action, StaffRole } from "@/domain/auth/policy";
import type { SessionUser } from "../http/context";

export const PUBLIC = "auth:public";
export const NO_CSRF = "auth:no_csrf";
export const PERMIT = "auth:permit";
export const STEP_UP = "auth:step_up";
export const STAFF = "auth:staff";
export const LIMIT = "auth:limit";
export const SUPPORT_OK = "auth:support_ok";

export const Public = () => SetMetadata(PUBLIC, true);
/** No Origin check (signed callbacks only; verify the signature in the handler). */
export const NoCsrf = () => SetMetadata(NO_CSRF, true);
/** Passes when policy.can(principal, action) is true for ANY listed action. */
export const Permit = (...actions: Action[]) => SetMetadata(PERMIT, actions);
/** Requires a fresh `x-step-up-token` (5 min). */
export const StepUp = () => SetMetadata(STEP_UP, true);
/** Platform staff only; optional list narrows the staff roles. */
export const Staff = (...roles: StaffRole[]) => SetMetadata(STAFF, roles);
/** Writes allowed during a support session (every other non-GET is refused while `act` is set). */
export const SupportOk = () => SetMetadata(SUPPORT_OK, true);

export type LimitName = "auth" | "write" | "read";
export const LIMITS: Record<LimitName, { limit: number; windowS: number }> = { auth: { limit: 10, windowS: 60 }, write: { limit: 60, windowS: 60 }, read: { limit: 600, windowS: 60 } };
export const Limit = (name: LimitName) => SetMetadata(LIMIT, name);

export const CurrentUser = createParamDecorator(
  (_: unknown, ctx: ExecutionContext): SessionUser | null => ctx.switchToHttp().getRequest<{ user?: SessionUser }>().user ?? null,
);
