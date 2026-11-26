import { Injectable } from "@nestjs/common";

/** nest-worker handlers for workspaces. Its crons (auth.cleanup, workspaces.close_expired, entitlements.expire, trial reminders, digest) live in platform/system.jobs.ts (N4). */
@Injectable()
export class WorkspacesJobs {}
