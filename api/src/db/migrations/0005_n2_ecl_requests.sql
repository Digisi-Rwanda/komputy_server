ALTER TABLE "ecl_collateral_types" ADD COLUMN "is_active" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "ecl_runs" ADD COLUMN "ref" varchar(16);--> statement-breakpoint
ALTER TABLE "ecl_runs" ADD COLUMN "description" text;--> statement-breakpoint
ALTER TABLE "ecl_runs" ADD COLUMN "assigned_reviewer_id" varchar(26);--> statement-breakpoint
ALTER TABLE "ecl_runs" ADD COLUMN "settings" jsonb;--> statement-breakpoint
ALTER TABLE "ecl_segments" ADD COLUMN "source" text DEFAULT 'manual' NOT NULL;--> statement-breakpoint
ALTER TABLE "ecl_segments" ADD COLUMN "first_seen_run_id" varchar(26);--> statement-breakpoint
CREATE UNIQUE INDEX "ecl_runs_tenant_ref_unique_idx" ON "ecl_runs" USING btree ("tenant_id","ref");