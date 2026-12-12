ALTER TABLE "lease_actual_payments" ADD COLUMN "currency" varchar(3);--> statement-breakpoint
ALTER TABLE "lease_actual_payments" ADD COLUMN "expected_functional" numeric(20, 2);--> statement-breakpoint
ALTER TABLE "lease_actual_payments" ADD COLUMN "paid_in" varchar(3);