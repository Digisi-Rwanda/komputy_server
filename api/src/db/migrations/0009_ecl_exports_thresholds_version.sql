CREATE TABLE "ecl_exports" (
	"id" varchar(26) PRIMARY KEY NOT NULL,
	"tenant_id" varchar(26) NOT NULL,
	"run_id" varchar(26) NOT NULL,
	"kind" text NOT NULL,
	"format" varchar(8),
	"status" varchar(16) DEFAULT 'pending' NOT NULL,
	"file_id" varchar(26),
	"error" text,
	"requested_by" varchar(26) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "ecl_thresholds" ADD COLUMN "version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "ecl_thresholds" ADD COLUMN "changed_by_user_id" varchar(26);--> statement-breakpoint
CREATE INDEX "ecl_exports_tenant_created_idx" ON "ecl_exports" USING btree ("tenant_id","created_at");