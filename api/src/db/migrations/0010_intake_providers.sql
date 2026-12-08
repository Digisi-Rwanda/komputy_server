ALTER TABLE "lease_entities" ALTER COLUMN "intake_model" SET DEFAULT 'qwen';--> statement-breakpoint
ALTER TABLE "lease_entities" ADD COLUMN "intake_fallback" boolean DEFAULT false NOT NULL;--> statement-breakpoint
UPDATE "lease_entities" SET "intake_model" = 'qwen' WHERE "intake_model" = 'opus';
