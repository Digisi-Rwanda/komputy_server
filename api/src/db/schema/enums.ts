import { pgEnum, timestamp } from "drizzle-orm/pg-core";

/** Union of the new review lifecycle and the original engine RunStatus values (queued, pd/lgd/ead_running, complete, deleted). */
export const eclRunStatus = pgEnum("ecl_run_status", [
  "draft",
  "validating",
  "validated",
  "needs_fixing",
  "queued",
  "computing",
  "pd_running",
  "lgd_running",
  "ead_running",
  "complete",
  "needs_review",
  "returned",
  "signed_off",
  "failed",
  "archived",
  "deleted",
]);

export const tz = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });
export const createdAt = () => tz("created_at").defaultNow().notNull();
export const updatedAt = () => tz("updated_at").defaultNow().notNull();
