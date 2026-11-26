ALTER TABLE "two_factor" ADD COLUMN "last_step" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "two_factor" ADD COLUMN "created_at" timestamp with time zone DEFAULT now() NOT NULL;