import { ClsModule, type ClsService, type ClsStore } from "nestjs-cls";
import type { IncomingMessage } from "node:http";
import type { EclRole, LeasesRole, StaffRole, WorkspaceRole } from "@/domain/auth/policy";

/** Claims of the access token, decoded by AuthGuard (plan §4.2). */
export type SessionUser = {
  id: string;
  sid: string;
  tenantId: string | null;
  workspaceRole: WorkspaceRole | null;
  services: { ecl: EclRole; leases: LeasesRole };
  staff: StaffRole | null;
  mfa: boolean;
  /** Staff user id acting inside this session (support session). */
  act?: string;
  /** Authz version: bumped on role change, checked at refresh. */
  av: number;
  email: string;
  name: string;
};

export interface RequestStore extends ClsStore {
  user: SessionUser | null;
  requestId: string;
  ip: string;
  ua: string;
  http?: boolean;
  /** Tenant for jobs (set by JobExplorer from payload.tenantId). HTTP uses user.tenantId. */
  tenantId?: string | null;
}
export type RequestContext = ClsService<RequestStore>;

// Fastify hands Nest middleware the raw IncomingMessage; main.ts genReqId writes the id back into x-request-id.
export const ContextModule = ClsModule.forRoot({
  global: true,
  middleware: {
    mount: true,
    setup: (cls: ClsService, req: IncomingMessage) => {
      cls.set("requestId", String(req.headers["x-request-id"] ?? ""));
      cls.set("ip", req.socket.remoteAddress ?? "");
      cls.set("ua", String(req.headers["user-agent"] ?? "").slice(0, 255));
      cls.set("user", null);
      cls.set("http", true);
    },
  },
});
