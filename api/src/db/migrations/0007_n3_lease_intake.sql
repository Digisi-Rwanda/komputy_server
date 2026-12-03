CREATE TABLE "lease_components" (
	"id" varchar(26) PRIMARY KEY NOT NULL,
	"tenant_id" varchar(26) NOT NULL,
	"version_id" varchar(26) NOT NULL,
	"name" text NOT NULL,
	"kind" varchar(16) NOT NULL,
	"amount" numeric(20, 2) NOT NULL,
	"frequency" varchar(16) NOT NULL
);
--> statement-breakpoint
CREATE TABLE "lease_options" (
	"id" varchar(26) PRIMARY KEY NOT NULL,
	"tenant_id" varchar(26) NOT NULL,
	"version_id" varchar(26) NOT NULL,
	"kind" varchar(16) NOT NULL,
	"exercise_from" date,
	"exercise_to" date,
	"new_end_date" date,
	"price" numeric(20, 2),
	"reasonably_certain" boolean NOT NULL
);
--> statement-breakpoint
CREATE TABLE "lease_payment_lines" (
	"id" varchar(26) PRIMARY KEY NOT NULL,
	"tenant_id" varchar(26) NOT NULL,
	"version_id" varchar(26) NOT NULL,
	"seq" integer NOT NULL,
	"from_date" date,
	"to_date" date,
	"amount" numeric(20, 2) NOT NULL,
	"frequency" varchar(16) NOT NULL,
	"kind" varchar(24) NOT NULL,
	"index_name" text,
	"index_base" text
);
--> statement-breakpoint
ALTER TABLE "lease_entities" ADD COLUMN "intake_ai_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "lease_entities" ADD COLUMN "intake_model" varchar(16) DEFAULT 'opus' NOT NULL;--> statement-breakpoint
ALTER TABLE "lease_entities" ADD COLUMN "intake_presets" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "lease_import_batches" ADD COLUMN "kind" varchar(16) DEFAULT 'legacy' NOT NULL;--> statement-breakpoint
ALTER TABLE "lease_import_batches" ADD COLUMN "preset" text;--> statement-breakpoint
ALTER TABLE "lease_import_batches" ADD COLUMN "sheets" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "lease_import_batches" ADD COLUMN "files" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "lease_import_rows" ADD COLUMN "status" varchar(16);--> statement-breakpoint
ALTER TABLE "lease_import_rows" ADD COLUMN "document_id" varchar(26);--> statement-breakpoint
ALTER TABLE "lease_import_rows" ADD COLUMN "file_name" text;--> statement-breakpoint
ALTER TABLE "lease_import_rows" ADD COLUMN "fields" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "lease_import_rows" ADD COLUMN "arrays" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "lease_import_rows" ADD COLUMN "model" varchar(32);--> statement-breakpoint
ALTER TABLE "lease_import_rows" ADD COLUMN "tokens" integer;--> statement-breakpoint
ALTER TABLE "lease_import_rows" ADD COLUMN "cost" numeric(12, 6);--> statement-breakpoint
ALTER TABLE "lease_import_rows" ADD COLUMN "message" text;--> statement-breakpoint
ALTER TABLE "lease_versions" ADD COLUMN "attributes" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "leases" ADD COLUMN "intake_source" jsonb;--> statement-breakpoint
ALTER TABLE "lease_components" ADD CONSTRAINT "lease_components_version_id_lease_versions_id_fk" FOREIGN KEY ("version_id") REFERENCES "public"."lease_versions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lease_options" ADD CONSTRAINT "lease_options_version_id_lease_versions_id_fk" FOREIGN KEY ("version_id") REFERENCES "public"."lease_versions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lease_payment_lines" ADD CONSTRAINT "lease_payment_lines_version_id_lease_versions_id_fk" FOREIGN KEY ("version_id") REFERENCES "public"."lease_versions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ix_lease_components_version_id" ON "lease_components" USING btree ("version_id");--> statement-breakpoint
CREATE INDEX "ix_lease_components_tenant_id" ON "lease_components" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "ix_lease_options_version_id" ON "lease_options" USING btree ("version_id");--> statement-breakpoint
CREATE INDEX "ix_lease_options_tenant_id" ON "lease_options" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "ix_lease_payment_lines_version_id" ON "lease_payment_lines" USING btree ("version_id");--> statement-breakpoint
CREATE INDEX "ix_lease_payment_lines_tenant_id" ON "lease_payment_lines" USING btree ("tenant_id");--> statement-breakpoint
ALTER TABLE "lease_payment_lines" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "lease_payment_lines" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON "lease_payment_lines" USING (coalesce(current_setting('app.tenant_id', true), '') = '' OR tenant_id = current_setting('app.tenant_id', true));
--> statement-breakpoint
ALTER TABLE "lease_options" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "lease_options" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON "lease_options" USING (coalesce(current_setting('app.tenant_id', true), '') = '' OR tenant_id = current_setting('app.tenant_id', true));
--> statement-breakpoint
ALTER TABLE "lease_components" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "lease_components" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON "lease_components" USING (coalesce(current_setting('app.tenant_id', true), '') = '' OR tenant_id = current_setting('app.tenant_id', true));
