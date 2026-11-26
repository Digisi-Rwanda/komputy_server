DROP TABLE "workspace_security_policy" CASCADE;--> statement-breakpoint
ALTER TABLE "users" DROP COLUMN "is_platform_admin";--> statement-breakpoint
ALTER TABLE "users" DROP COLUMN "totp_secret_encrypted";--> statement-breakpoint
ALTER TABLE "users" DROP COLUMN "totp_enabled";--> statement-breakpoint
ALTER TABLE "users" DROP COLUMN "totp_backup_codes";--> statement-breakpoint
ALTER TABLE "users" DROP COLUMN "platform_role";