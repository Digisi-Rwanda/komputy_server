CREATE TYPE "public"."ecl_run_status" AS ENUM('draft', 'validating', 'validated', 'needs_fixing', 'queued', 'computing', 'pd_running', 'lgd_running', 'ead_running', 'complete', 'needs_review', 'returned', 'signed_off', 'failed', 'archived', 'deleted');--> statement-breakpoint
CREATE TABLE "accounts" (
	"id" varchar(26) PRIMARY KEY NOT NULL,
	"user_id" varchar(26) NOT NULL,
	"account_id" text NOT NULL,
	"provider_id" text NOT NULL,
	"access_token" text,
	"refresh_token" text,
	"id_token" text,
	"access_token_expires_at" timestamp with time zone,
	"refresh_token_expires_at" timestamp with time zone,
	"scope" text,
	"password" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "jwks" (
	"id" varchar(26) PRIMARY KEY NOT NULL,
	"public_key" text NOT NULL,
	"private_key" text NOT NULL,
	"alg" text,
	"crv" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "password_reset_tokens" (
	"id" varchar(26) PRIMARY KEY NOT NULL,
	"user_id" varchar(26) NOT NULL,
	"token_hash" varchar(64) NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "password_reset_tokens_token_hash_key" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE "refresh_tokens" (
	"id" varchar(26) PRIMARY KEY NOT NULL,
	"user_id" varchar(26) NOT NULL,
	"session_id" varchar(26) NOT NULL,
	"token_family_id" varchar(26) NOT NULL,
	"token_hash" varchar(64) NOT NULL,
	"is_revoked" boolean DEFAULT false NOT NULL,
	"revoked_at" timestamp with time zone,
	"replaced_by_id" varchar(26),
	"expires_at" timestamp with time zone NOT NULL,
	"last_used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "refresh_tokens_token_hash_key" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE "sessions" (
	"id" varchar(26) PRIMARY KEY NOT NULL,
	"user_id" varchar(26) NOT NULL,
	"token" text,
	"expires_at" timestamp with time zone NOT NULL,
	"ip_address" text,
	"ip_address_hash" varchar(64),
	"user_agent" text,
	"device_type" varchar(16) DEFAULT 'unknown' NOT NULL,
	"device_name" text,
	"device" text,
	"browser" text,
	"country" varchar(8),
	"active_organization_id" varchar(26),
	"impersonated_by" varchar(26),
	"last_active_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	"revoke_reason" varchar(32),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sessions_token_key" UNIQUE("token")
);
--> statement-breakpoint
CREATE TABLE "two_factor" (
	"id" varchar(26) PRIMARY KEY NOT NULL,
	"user_id" varchar(26) NOT NULL,
	"secret" text NOT NULL,
	"backup_codes" text NOT NULL,
	"verified" boolean DEFAULT true NOT NULL,
	"failed_verification_count" integer DEFAULT 0 NOT NULL,
	"locked_until" timestamp with time zone,
	CONSTRAINT "two_factor_user_id_key" UNIQUE("user_id")
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" varchar(26) PRIMARY KEY NOT NULL,
	"email" text NOT NULL,
	"name" text NOT NULL,
	"hashed_password" text DEFAULT '' NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"is_email_verified" boolean DEFAULT false NOT NULL,
	"is_platform_admin" boolean DEFAULT false NOT NULL,
	"failed_login_count" integer DEFAULT 0 NOT NULL,
	"locked_until" timestamp with time zone,
	"last_login_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"totp_secret_encrypted" text,
	"totp_enabled" boolean DEFAULT false NOT NULL,
	"totp_backup_codes" jsonb,
	"title" text,
	"avatar_storage_path" text,
	"platform_role" varchar(16),
	"phone" varchar(32),
	"locale" varchar(8) DEFAULT 'en' NOT NULL,
	"time_zone" varchar(64) DEFAULT 'Africa/Kigali' NOT NULL,
	"number_format" varchar(16) DEFAULT '1,234.56' NOT NULL,
	"image" text,
	"avatar_data" text
);
--> statement-breakpoint
CREATE TABLE "verification_tokens" (
	"id" varchar(26) PRIMARY KEY NOT NULL,
	"user_id" varchar(26),
	"identifier" text,
	"purpose" varchar(32) DEFAULT 'email_verification' NOT NULL,
	"token_hash" varchar(64) NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"verified_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "verification_tokens_token_hash_key" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE "invitations" (
	"id" varchar(26) PRIMARY KEY NOT NULL,
	"email" text NOT NULL,
	"tenant_id" varchar(26) NOT NULL,
	"invited_by_user_id" varchar(26) NOT NULL,
	"role" varchar(32) DEFAULT 'analyst' NOT NULL,
	"token_hash" varchar(64),
	"status" varchar(32) DEFAULT 'pending' NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"accepted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"workspace_role" varchar(16) DEFAULT 'member' NOT NULL,
	"service_roles" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"message" text,
	CONSTRAINT "invitations_token_hash_key" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE "member_service_roles" (
	"id" varchar(26) PRIMARY KEY NOT NULL,
	"tenant_id" varchar(26) NOT NULL,
	"membership_id" varchar(26) NOT NULL,
	"service" varchar(16) NOT NULL,
	"role" varchar(16) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "member_service_roles_membership_id_service_key" UNIQUE("membership_id","service")
);
--> statement-breakpoint
CREATE TABLE "tenant_memberships" (
	"id" varchar(26) PRIMARY KEY NOT NULL,
	"user_id" varchar(26) NOT NULL,
	"tenant_id" varchar(26) NOT NULL,
	"role" varchar(32) DEFAULT 'analyst' NOT NULL,
	"status" varchar(32) DEFAULT 'active' NOT NULL,
	"joined_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"workspace_role" varchar(16) DEFAULT 'member' NOT NULL,
	CONSTRAINT "memberships_unique" UNIQUE("user_id","tenant_id")
);
--> statement-breakpoint
CREATE TABLE "tenants" (
	"id" varchar(26) PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"slug" text NOT NULL,
	"plan" varchar(32) DEFAULT 'trial' NOT NULL,
	"status" varchar(32) DEFAULT 'trial' NOT NULL,
	"currency" varchar(8) DEFAULT 'USD' NOT NULL,
	"reporting_cadence" varchar(16) DEFAULT 'monthly' NOT NULL,
	"timezone" varchar(64) DEFAULT 'Africa/Kigali' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"region" text,
	"mrr_cents" integer DEFAULT 0 NOT NULL,
	"engine_version_pin" text,
	"close_requested_at" timestamp with time zone,
	"close_requested_by" varchar(26),
	"logo" text,
	"metadata" text,
	"legal_name" text,
	"country" varchar(64),
	"fiscal_year_end" varchar(5) DEFAULT '12-31' NOT NULL,
	"require_mfa" boolean DEFAULT false NOT NULL,
	"allowed_domains" text[] DEFAULT '{}'::text[] NOT NULL,
	"session_timeout_hours" integer DEFAULT 8 NOT NULL,
	"idle_signout" boolean DEFAULT true NOT NULL,
	"support_policy" varchar(8) DEFAULT 'ask' NOT NULL,
	"account_manager_id" varchar(26),
	"authz_version" integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "workspace_notes" (
	"id" varchar(26) PRIMARY KEY NOT NULL,
	"tenant_id" varchar(26) NOT NULL,
	"author_id" varchar(26),
	"body" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "workspace_security_policy" (
	"tenant_id" varchar(26) PRIMARY KEY NOT NULL,
	"require_mfa" boolean DEFAULT false NOT NULL,
	"allowed_domains" text[] DEFAULT '{}'::text[] NOT NULL,
	"session_timeout_hours" integer DEFAULT 8 NOT NULL,
	"idle_signout" boolean DEFAULT true NOT NULL,
	"support_policy" varchar(8) DEFAULT 'ask' NOT NULL,
	"updated_by" varchar(26),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "access_requests" (
	"id" varchar(26) PRIMARY KEY NOT NULL,
	"code" varchar(16) NOT NULL,
	"tenant_id" varchar(26),
	"requester_id" varchar(26),
	"kind" varchar(16) NOT NULL,
	"service" varchar(16),
	"scope" varchar(8) NOT NULL,
	"status" varchar(16) DEFAULT 'open' NOT NULL,
	"details" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"assignee_id" varchar(26),
	"source" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "access_requests_code_key" UNIQUE("code")
);
--> statement-breakpoint
CREATE TABLE "catalog" (
	"id" varchar(16) PRIMARY KEY NOT NULL,
	"draft" jsonb NOT NULL,
	"published" jsonb NOT NULL,
	"published_at" timestamp with time zone,
	"published_by" varchar(26),
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "entitlements" (
	"id" varchar(26) PRIMARY KEY NOT NULL,
	"tenant_id" varchar(26) NOT NULL,
	"service" varchar(16) NOT NULL,
	"state" varchar(16) NOT NULL,
	"trial_ends_at" timestamp with time zone,
	"starts_at" timestamp with time zone,
	"ends_at" timestamp with time zone,
	"limits" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"watermark" boolean DEFAULT false NOT NULL,
	"contract_ref" text,
	"price_note" text,
	"client_message" text,
	"updated_by" varchar(26),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "entitlements_tenant_id_service_key" UNIQUE("tenant_id","service")
);
--> statement-breakpoint
CREATE TABLE "request_events" (
	"id" varchar(26) PRIMARY KEY NOT NULL,
	"request_id" varchar(26) NOT NULL,
	"actor_id" varchar(26),
	"kind" varchar(16) NOT NULL,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "usage_counters" (
	"tenant_id" varchar(26) NOT NULL,
	"service" varchar(16) NOT NULL,
	"metric" varchar(32) NOT NULL,
	"period" varchar(7) NOT NULL,
	"count" bigint DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "usage_counters_tenant_id_service_metric_period_pk" PRIMARY KEY("tenant_id","service","metric","period")
);
--> statement-breakpoint
CREATE TABLE "engine_versions" (
	"id" varchar(26) PRIMARY KEY NOT NULL,
	"version" text NOT NULL,
	"service" varchar(16) DEFAULT 'ecl' NOT NULL,
	"status" varchar(16) DEFAULT 'available' NOT NULL,
	"notes" text,
	"is_current" boolean DEFAULT false NOT NULL,
	"release_date" date,
	"changelog" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_by_user_id" varchar(26),
	"promoted_at" timestamp with time zone,
	"promoted_by" varchar(26),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "engine_versions_version_service_key" UNIQUE("version","service")
);
--> statement-breakpoint
CREATE TABLE "impersonation_sessions" (
	"id" varchar(26) PRIMARY KEY NOT NULL,
	"platform_user_id" varchar(26) NOT NULL,
	"target_tenant_id" varchar(26) NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "staff" (
	"user_id" varchar(26) PRIMARY KEY NOT NULL,
	"role" varchar(16) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "support_sessions" (
	"id" varchar(26) PRIMARY KEY NOT NULL,
	"tenant_id" varchar(26) NOT NULL,
	"staff_id" varchar(26) NOT NULL,
	"reason" text NOT NULL,
	"minutes" integer NOT NULL,
	"status" varchar(12) DEFAULT 'requested' NOT NULL,
	"decided_by" varchar(26),
	"decided_at" timestamp with time zone,
	"starts_at" timestamp with time zone,
	"ends_at" timestamp with time zone,
	"ended_by" varchar(26),
	"actions_logged" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ck_support_sessions_minutes" CHECK ("support_sessions"."minutes" >= 15 AND "support_sessions"."minutes" <= 120)
);
--> statement-breakpoint
CREATE TABLE "email_outbox" (
	"id" varchar(26) PRIMARY KEY NOT NULL,
	"task_name" varchar(100) NOT NULL,
	"payload" jsonb NOT NULL,
	"status" varchar(20) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"dispatched_at" timestamp with time zone,
	"dispatch_attempts" integer DEFAULT 0 NOT NULL,
	"last_dispatch_error" text
);
--> statement-breakpoint
CREATE TABLE "notification_preferences" (
	"id" varchar(26) PRIMARY KEY NOT NULL,
	"user_id" varchar(26) NOT NULL,
	"run_completed" boolean DEFAULT true NOT NULL,
	"run_failed" boolean DEFAULT true NOT NULL,
	"weekly_summary" boolean DEFAULT false NOT NULL,
	"member_joined" boolean DEFAULT true NOT NULL,
	"product_updates" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"matrix" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"muted_kinds" text[] DEFAULT '{}'::text[] NOT NULL,
	"digest" varchar(8) DEFAULT 'daily' NOT NULL,
	CONSTRAINT "notification_preferences_user_id_key" UNIQUE("user_id")
);
--> statement-breakpoint
CREATE TABLE "user_notifications" (
	"id" varchar(26) PRIMARY KEY NOT NULL,
	"user_id" varchar(26) NOT NULL,
	"tenant_id" varchar(26) NOT NULL,
	"kind" varchar(32) NOT NULL,
	"title" varchar(255) NOT NULL,
	"body" text NOT NULL,
	"is_read" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"read_at" timestamp with time zone,
	"href" text,
	"action" varchar(32)
);
--> statement-breakpoint
CREATE TABLE "audit_logs" (
	"id" varchar(26) PRIMARY KEY NOT NULL,
	"tenant_id" varchar(26),
	"actor_id" varchar(26),
	"action" varchar(64) NOT NULL,
	"resource_type" varchar(64),
	"resource_id" varchar(64),
	"status" varchar(20) DEFAULT 'success' NOT NULL,
	"error_code" varchar(50),
	"details" jsonb,
	"ip_address" text,
	"user_agent" text,
	"ip_address_hash" varchar(64),
	"user_agent_hash" varchar(64),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"chain_seq" bigint,
	"chain_prev" varchar(64),
	"chain_hash" varchar(64),
	CONSTRAINT "audit_logs_chain_seq_key" UNIQUE("chain_seq")
);
--> statement-breakpoint
CREATE TABLE "files" (
	"id" varchar(26) PRIMARY KEY NOT NULL,
	"tenant_id" varchar(26),
	"purpose" text NOT NULL,
	"key" text NOT NULL,
	"filename" text,
	"content_type" text,
	"size" bigint,
	"sha256" varchar(64),
	"status" text DEFAULT 'pending' NOT NULL,
	"upload_id" text,
	"created_by" varchar(26),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "files_key_key" UNIQUE("key")
);
--> statement-breakpoint
CREATE TABLE "idempotency_keys" (
	"key" varchar(128) NOT NULL,
	"user_id" varchar(64) NOT NULL,
	"body_hash" varchar(64) NOT NULL,
	"status" integer,
	"response" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "idempotency_keys_key_user_id_pk" PRIMARY KEY("key","user_id")
);
--> statement-breakpoint
CREATE TABLE "outbox" (
	"id" varchar(26) PRIMARY KEY NOT NULL,
	"tenant_id" varchar(26),
	"type" text NOT NULL,
	"queue" text NOT NULL,
	"payload" jsonb NOT NULL,
	"run_at" timestamp with time zone DEFAULT now() NOT NULL,
	"sent_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ecl_collateral_types" (
	"id" varchar(26) PRIMARY KEY NOT NULL,
	"tenant_id" varchar(26) NOT NULL,
	"name" text NOT NULL,
	"haircut" numeric(5, 2) NOT NULL,
	"time_to_realize" integer NOT NULL,
	"created_by_user_id" varchar(26) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "ecl_ead_results" (
	"id" varchar(26) PRIMARY KEY NOT NULL,
	"run_id" varchar(26) NOT NULL,
	"tenant_id" varchar(26) NOT NULL,
	"loan_id" text NOT NULL,
	"customer_id" text NOT NULL,
	"segment" text NOT NULL,
	"stage" text NOT NULL,
	"snapshot_date" date NOT NULL,
	"period_since_orig" integer NOT NULL,
	"period_to_discount" integer NOT NULL,
	"monthly_instalment" numeric(20, 6) NOT NULL,
	"bal_after_repayment" numeric(20, 6) NOT NULL,
	"bal_after_missed" numeric(20, 6) NOT NULL,
	"marginal_pd" numeric(10, 8),
	"lgw" numeric(10, 8) NOT NULL,
	"lgd" numeric(10, 8) NOT NULL,
	"credit_loss" numeric(20, 6) NOT NULL,
	"discounted_ecl" numeric(20, 6) NOT NULL,
	"cure_rate" numeric(10, 8),
	"treatment" text,
	"pd_rule" text
);
--> statement-breakpoint
CREATE TABLE "ecl_lgd_results" (
	"id" varchar(26) PRIMARY KEY NOT NULL,
	"run_id" varchar(26) NOT NULL,
	"tenant_id" varchar(26) NOT NULL,
	"loan_id" text NOT NULL,
	"customer_id" text NOT NULL,
	"eir" numeric(10, 8) NOT NULL,
	"sum_discounted_collat" numeric(20, 6) NOT NULL,
	CONSTRAINT "ecl_lgd_results_unique" UNIQUE("run_id","loan_id")
);
--> statement-breakpoint
CREATE TABLE "ecl_loan_summaries" (
	"id" varchar(26) PRIMARY KEY NOT NULL,
	"run_id" varchar(26) NOT NULL,
	"tenant_id" varchar(26) NOT NULL,
	"loan_id" text NOT NULL,
	"customer_id" text NOT NULL,
	"segment" text NOT NULL,
	"stage" text NOT NULL,
	"reporting_date" date NOT NULL,
	"outstanding" numeric(20, 6) NOT NULL,
	"discounted_collateral" numeric(20, 6) NOT NULL,
	"ecl_before_cap" numeric(20, 6) NOT NULL,
	"ecl_capped" boolean NOT NULL,
	"total_ecl" numeric(20, 6) NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ecl_output_artifacts" (
	"id" varchar(26) PRIMARY KEY NOT NULL,
	"run_id" varchar(26) NOT NULL,
	"tenant_id" varchar(26) NOT NULL,
	"kind" text NOT NULL,
	"storage_path" text NOT NULL,
	"sha256" varchar(64) NOT NULL,
	"file_size_bytes" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ecl_pd_observation_snapshots" (
	"id" varchar(26) PRIMARY KEY NOT NULL,
	"run_id" varchar(26) NOT NULL,
	"tenant_id" varchar(26) NOT NULL,
	"engine_version" text NOT NULL,
	"payload" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ecl_pd_results" (
	"id" varchar(26) PRIMARY KEY NOT NULL,
	"run_id" varchar(26) NOT NULL,
	"tenant_id" varchar(26) NOT NULL,
	"segment" text NOT NULL,
	"month" integer NOT NULL,
	"transition" text NOT NULL,
	"s1_prob" numeric(10, 8) NOT NULL,
	"s2_prob" numeric(10, 8) NOT NULL,
	"s3_prob" numeric(10, 8) NOT NULL,
	"marginal_pd" numeric(10, 8) NOT NULL,
	"cure_rate" numeric(10, 8) NOT NULL,
	CONSTRAINT "ecl_pd_results_unique" UNIQUE("run_id","segment","month","transition")
);
--> statement-breakpoint
CREATE TABLE "ecl_run_exceptions" (
	"id" varchar(26) PRIMARY KEY NOT NULL,
	"run_id" varchar(26) NOT NULL,
	"tenant_id" varchar(26) NOT NULL,
	"seq" integer NOT NULL,
	"category" text NOT NULL,
	"dataset" text NOT NULL,
	"loan_id" text DEFAULT '' NOT NULL,
	"customer_id" text DEFAULT '' NOT NULL,
	"field" text NOT NULL,
	"value" text DEFAULT '' NOT NULL,
	"issue" text NOT NULL,
	"action" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ecl_run_review_events" (
	"id" varchar(26) PRIMARY KEY NOT NULL,
	"run_id" varchar(26) NOT NULL,
	"tenant_id" varchar(26) NOT NULL,
	"user_id" varchar(26) NOT NULL,
	"action" varchar(16) NOT NULL,
	"comment" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ecl_run_uploads" (
	"id" varchar(26) PRIMARY KEY NOT NULL,
	"run_id" varchar(26) NOT NULL,
	"tenant_id" varchar(26) NOT NULL,
	"kind" text NOT NULL,
	"original_filename" text NOT NULL,
	"sha256" varchar(64) NOT NULL,
	"storage_path" text NOT NULL,
	"file_size_bytes" bigint NOT NULL,
	"sheet_count" integer,
	"row_count" integer,
	"validation_status" text,
	"warnings_accepted" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ecl_runs" (
	"id" varchar(26) PRIMARY KEY NOT NULL,
	"tenant_id" varchar(26) NOT NULL,
	"created_by_user_id" varchar(26) NOT NULL,
	"name" text NOT NULL,
	"reporting_period" text,
	"currency" varchar(8) DEFAULT 'USD' NOT NULL,
	"reporting_date" date,
	"reconciliation" jsonb,
	"status" "ecl_run_status" DEFAULT 'draft' NOT NULL,
	"engine_version" text DEFAULT 'v1.0.0' NOT NULL,
	"engine_progress" jsonb,
	"input_hashes" jsonb,
	"combine_pd_files" boolean DEFAULT true NOT NULL,
	"failure_stage" text,
	"failure_message" text,
	"failure_ref" text,
	"total_ecl" numeric(20, 6),
	"total_outstanding" numeric(20, 6),
	"coverage_ratio" numeric(10, 6),
	"run_warnings" jsonb,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"deleted_by_user_id" varchar(26),
	"review_status" varchar(16),
	"reviewed_by_user_id" varchar(26),
	"signed_off_at" timestamp with time zone,
	"locked_at" timestamp with time zone,
	"supersedes_run_id" varchar(26)
);
--> statement-breakpoint
CREATE TABLE "ecl_segments" (
	"id" varchar(26) PRIMARY KEY NOT NULL,
	"tenant_id" varchar(26) NOT NULL,
	"name" text NOT NULL,
	"code" text,
	"created_by_user_id" varchar(26) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"is_active" boolean DEFAULT true NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ecl_templates" (
	"id" varchar(26) PRIMARY KEY NOT NULL,
	"tenant_id" varchar(26) NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"file_id" varchar(26),
	"mapping" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"is_default" boolean DEFAULT false NOT NULL,
	"created_by_user_id" varchar(26) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "ecl_thresholds" (
	"id" varchar(26) PRIMARY KEY NOT NULL,
	"tenant_id" varchar(26) NOT NULL,
	"max_month_gap" integer DEFAULT 1 NOT NULL,
	"min_transitions" integer DEFAULT 3 NOT NULL,
	"stage3_share_min" numeric(6, 4) DEFAULT '0' NOT NULL,
	"stage3_share_max" numeric(6, 4) DEFAULT '0.4' NOT NULL,
	"cure_rate_min" numeric(6, 4) DEFAULT '0.02' NOT NULL,
	"cure_rate_max" numeric(6, 4) DEFAULT '0.9' NOT NULL,
	"offbooks_abs_band" numeric(6, 4) DEFAULT '0.1' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "ecl_validation_jobs" (
	"id" varchar(26) PRIMARY KEY NOT NULL,
	"tenant_id" varchar(26) NOT NULL,
	"run_id" varchar(26) NOT NULL,
	"scope" varchar(8) NOT NULL,
	"status" varchar(16) NOT NULL,
	"result" jsonb,
	"error" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "lease_actual_payments" (
	"id" varchar(26) PRIMARY KEY NOT NULL,
	"tenant_id" varchar(26) NOT NULL,
	"close_id" varchar(26) NOT NULL,
	"date" date NOT NULL,
	"vendor" text NOT NULL,
	"amount" numeric(20, 2) NOT NULL,
	"reference" text NOT NULL,
	"lease_id" varchar(26),
	"expected" numeric(20, 2),
	"match" varchar(16) NOT NULL,
	"resolution" varchar(16),
	"resolution_note" text,
	"resolved_by" varchar(26)
);
--> statement-breakpoint
CREATE TABLE "lease_alerts_sent" (
	"tenant_id" varchar(26) NOT NULL,
	"lease_id" varchar(26) NOT NULL,
	"key" varchar(64) NOT NULL,
	"sent_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "lease_alerts_sent_pkey" PRIMARY KEY("lease_id","key")
);
--> statement-breakpoint
CREATE TABLE "lease_books" (
	"lease_id" varchar(26) PRIMARY KEY NOT NULL,
	"tenant_id" varchar(26) NOT NULL,
	"chain_checksum" varchar(64) NOT NULL,
	"engine_version" varchar(32) NOT NULL,
	"exempt" boolean NOT NULL,
	"rows" jsonb NOT NULL,
	"journals" jsonb NOT NULL,
	"segments" jsonb NOT NULL,
	"computed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "lease_close_runs" (
	"id" varchar(26) PRIMARY KEY NOT NULL,
	"tenant_id" varchar(26) NOT NULL,
	"period" varchar(7) NOT NULL,
	"steps" jsonb NOT NULL,
	"batch_id" varchar(26),
	"started_by" varchar(26) NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "lease_close_runs_tenant_id_period_key" UNIQUE("tenant_id","period")
);
--> statement-breakpoint
CREATE TABLE "lease_counterparties" (
	"id" varchar(26) PRIMARY KEY NOT NULL,
	"tenant_id" varchar(26) NOT NULL,
	"name" text NOT NULL,
	"vendor_ref" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "lease_documents" (
	"id" varchar(26) PRIMARY KEY NOT NULL,
	"tenant_id" varchar(26) NOT NULL,
	"lease_id" varchar(26) NOT NULL,
	"version_n" integer NOT NULL,
	"name" text NOT NULL,
	"size" integer NOT NULL,
	"content_type" text NOT NULL,
	"sha256" varchar(64) NOT NULL,
	"kind" varchar(16) NOT NULL,
	"storage_key" text NOT NULL,
	"uploaded_by" varchar(26) NOT NULL,
	"uploaded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "lease_documents_tenant_id_sha256_key" UNIQUE("tenant_id","sha256")
);
--> statement-breakpoint
CREATE TABLE "lease_entities" (
	"id" varchar(26) PRIMARY KEY NOT NULL,
	"tenant_id" varchar(26) NOT NULL,
	"name" text NOT NULL,
	"currency" varchar(8) NOT NULL,
	"country" text DEFAULT '' NOT NULL,
	"fy_start_month" integer DEFAULT 1 NOT NULL,
	"book_name" text NOT NULL,
	"framework" varchar(16) DEFAULT 'IFRS16' NOT NULL,
	"standard_version" text DEFAULT 'IFRS 16 (2016, as amended)' NOT NULL,
	"lease_seq" integer DEFAULT 0 NOT NULL,
	"batch_seq" integer DEFAULT 0 NOT NULL,
	"import_seq" integer DEFAULT 0 NOT NULL,
	"import_mapping" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "lease_entities_tenant_id_key" UNIQUE("tenant_id")
);
--> statement-breakpoint
CREATE TABLE "lease_import_batches" (
	"id" varchar(26) PRIMARY KEY NOT NULL,
	"tenant_id" varchar(26) NOT NULL,
	"code" varchar(16) NOT NULL,
	"file_name" text NOT NULL,
	"sha256" varchar(64) NOT NULL,
	"size" integer NOT NULL,
	"status" varchar(16) NOT NULL,
	"progress" integer DEFAULT 0 NOT NULL,
	"retry_only" boolean DEFAULT false NOT NULL,
	"headers" jsonb NOT NULL,
	"mapping" jsonb NOT NULL,
	"warnings_accepted" boolean DEFAULT false NOT NULL,
	"warnings_accepted_by" varchar(26),
	"template_version" text NOT NULL,
	"created_by" varchar(26) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"committed_by" varchar(26),
	"committed_at" timestamp with time zone,
	CONSTRAINT "lease_import_batches_tenant_id_code_key" UNIQUE("tenant_id","code")
);
--> statement-breakpoint
CREATE TABLE "lease_import_rows" (
	"id" serial PRIMARY KEY NOT NULL,
	"tenant_id" varchar(26) NOT NULL,
	"batch_id" varchar(26) NOT NULL,
	"row" integer NOT NULL,
	"ref" text DEFAULT '' NOT NULL,
	"name" text DEFAULT '' NOT NULL,
	"values" jsonb NOT NULL,
	"issues" jsonb NOT NULL,
	"action" varchar(16) DEFAULT 'create' NOT NULL,
	"lease_id" varchar(26),
	"outcome" varchar(16),
	"outcome_message" text
);
--> statement-breakpoint
CREATE TABLE "lease_journal_batches" (
	"id" varchar(26) PRIMARY KEY NOT NULL,
	"tenant_id" varchar(26) NOT NULL,
	"code" varchar(32) NOT NULL,
	"period" varchar(7) NOT NULL,
	"type" varchar(16) NOT NULL,
	"status" varchar(16) NOT NULL,
	"source_checksum" varchar(64) DEFAULT '' NOT NULL,
	"idempotency_key" text NOT NULL,
	"created_by" varchar(26) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"approved_by" varchar(26),
	"approved_at" timestamp with time zone,
	"exported_at" timestamp with time zone,
	"erp_ref" text,
	"posted_by" varchar(26),
	"posted_at" timestamp with time zone,
	"reversal_of" varchar(26),
	"reversed_by" varchar(26),
	CONSTRAINT "lease_journal_batches_idempotency_key_key" UNIQUE("idempotency_key"),
	CONSTRAINT "lease_journal_batches_tenant_id_code_key" UNIQUE("tenant_id","code")
);
--> statement-breakpoint
CREATE TABLE "lease_journal_lines" (
	"id" serial PRIMARY KEY NOT NULL,
	"tenant_id" varchar(26) NOT NULL,
	"batch_id" varchar(26) NOT NULL,
	"lease_id" varchar(26) NOT NULL,
	"account" varchar(32) NOT NULL,
	"kind" varchar(16) NOT NULL,
	"debit" numeric(20, 2) NOT NULL,
	"credit" numeric(20, 2) NOT NULL,
	"catch_up" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "lease_periods" (
	"id" varchar(26) PRIMARY KEY NOT NULL,
	"tenant_id" varchar(26) NOT NULL,
	"key" varchar(7) NOT NULL,
	"status" varchar(16) DEFAULT 'open' NOT NULL,
	"locked_by" varchar(26),
	"locked_at" timestamp with time zone,
	"reopen_log" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "lease_periods_tenant_id_key_key" UNIQUE("tenant_id","key")
);
--> statement-breakpoint
CREATE TABLE "lease_posted_balances" (
	"tenant_id" varchar(26) NOT NULL,
	"lease_id" varchar(26) NOT NULL,
	"account" varchar(32) NOT NULL,
	"amount" numeric(20, 2) NOT NULL,
	CONSTRAINT "lease_posted_balances_pkey" PRIMARY KEY("lease_id","account")
);
--> statement-breakpoint
CREATE TABLE "lease_saved_views" (
	"id" varchar(26) PRIMARY KEY NOT NULL,
	"tenant_id" varchar(26) NOT NULL,
	"user_id" varchar(26) NOT NULL,
	"name" text NOT NULL,
	"query" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "lease_setup_versions" (
	"id" varchar(26) PRIMARY KEY NOT NULL,
	"tenant_id" varchar(26) NOT NULL,
	"kind" varchar(16) NOT NULL,
	"version" integer NOT NULL,
	"effective_from" date NOT NULL,
	"status" varchar(16) NOT NULL,
	"reason" text NOT NULL,
	"data" jsonb NOT NULL,
	"created_by" varchar(26) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"approved_by" varchar(26),
	"approved_at" timestamp with time zone,
	CONSTRAINT "lease_setup_versions_tenant_id_kind_version_key" UNIQUE("tenant_id","kind","version")
);
--> statement-breakpoint
CREATE TABLE "lease_versions" (
	"id" varchar(26) PRIMARY KEY NOT NULL,
	"tenant_id" varchar(26) NOT NULL,
	"lease_id" varchar(26) NOT NULL,
	"n" integer NOT NULL,
	"status" varchar(16) NOT NULL,
	"event" varchar(16) NOT NULL,
	"effective_date" date,
	"reason" text DEFAULT '' NOT NULL,
	"terms" jsonb NOT NULL,
	"assessment" jsonb NOT NULL,
	"rate" jsonb NOT NULL,
	"scope_decrease" numeric(12, 8),
	"termination_penalty" numeric(20, 2),
	"comments" jsonb NOT NULL,
	"created_by" varchar(26) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"submitted_by" varchar(26),
	"submitted_at" timestamp with time zone,
	"approver_id" varchar(26),
	"decided_by" varchar(26),
	"decided_at" timestamp with time zone,
	"calc_liability" numeric(20, 2),
	"calc_rou" numeric(20, 2),
	"calc_checks_ok" boolean,
	"calc_at" timestamp with time zone,
	"input_checksum" varchar(64),
	"engine_version" varchar(32),
	CONSTRAINT "lease_versions_lease_id_n_key" UNIQUE("lease_id","n")
);
--> statement-breakpoint
CREATE TABLE "leases" (
	"id" varchar(26) PRIMARY KEY NOT NULL,
	"tenant_id" varchar(26) NOT NULL,
	"code" varchar(16) NOT NULL,
	"name" text NOT NULL,
	"asset_class" varchar(16) NOT NULL,
	"counterparty_id" varchar(26) DEFAULT '' NOT NULL,
	"entity_id" varchar(26) NOT NULL,
	"location" text DEFAULT '' NOT NULL,
	"currency" varchar(8) NOT NULL,
	"owner_id" varchar(26) NOT NULL,
	"cost_centre" text DEFAULT '' NOT NULL,
	"contract_total" numeric(20, 2),
	"signature_date" date,
	"contract_end_date" date,
	"wizard_step" integer DEFAULT 0 NOT NULL,
	"rev" integer DEFAULT 1 NOT NULL,
	"import_batch_id" varchar(26),
	"verification_failed" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "leases_tenant_id_code_key" UNIQUE("tenant_id","code")
);
--> statement-breakpoint
ALTER TABLE "accounts" ADD CONSTRAINT "accounts_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "password_reset_tokens" ADD CONSTRAINT "password_reset_tokens_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "refresh_tokens" ADD CONSTRAINT "refresh_tokens_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "refresh_tokens" ADD CONSTRAINT "refresh_tokens_session_id_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_active_organization_id_tenants_id_fk" FOREIGN KEY ("active_organization_id") REFERENCES "public"."tenants"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "two_factor" ADD CONSTRAINT "two_factor_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "verification_tokens" ADD CONSTRAINT "verification_tokens_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invitations" ADD CONSTRAINT "invitations_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "member_service_roles" ADD CONSTRAINT "member_service_roles_membership_id_tenant_memberships_id_fk" FOREIGN KEY ("membership_id") REFERENCES "public"."tenant_memberships"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tenant_memberships" ADD CONSTRAINT "tenant_memberships_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tenant_memberships" ADD CONSTRAINT "tenant_memberships_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tenants" ADD CONSTRAINT "tenants_account_manager_id_users_id_fk" FOREIGN KEY ("account_manager_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_notes" ADD CONSTRAINT "workspace_notes_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_notes" ADD CONSTRAINT "workspace_notes_author_id_users_id_fk" FOREIGN KEY ("author_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_security_policy" ADD CONSTRAINT "workspace_security_policy_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_security_policy" ADD CONSTRAINT "workspace_security_policy_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "access_requests" ADD CONSTRAINT "access_requests_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "access_requests" ADD CONSTRAINT "access_requests_requester_id_users_id_fk" FOREIGN KEY ("requester_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "access_requests" ADD CONSTRAINT "access_requests_assignee_id_users_id_fk" FOREIGN KEY ("assignee_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "catalog" ADD CONSTRAINT "catalog_published_by_users_id_fk" FOREIGN KEY ("published_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "entitlements" ADD CONSTRAINT "entitlements_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "entitlements" ADD CONSTRAINT "entitlements_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "request_events" ADD CONSTRAINT "request_events_request_id_access_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."access_requests"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "request_events" ADD CONSTRAINT "request_events_actor_id_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usage_counters" ADD CONSTRAINT "usage_counters_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "staff" ADD CONSTRAINT "staff_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "support_sessions" ADD CONSTRAINT "support_sessions_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "support_sessions" ADD CONSTRAINT "support_sessions_staff_id_users_id_fk" FOREIGN KEY ("staff_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "support_sessions" ADD CONSTRAINT "support_sessions_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "support_sessions" ADD CONSTRAINT "support_sessions_ended_by_users_id_fk" FOREIGN KEY ("ended_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_preferences" ADD CONSTRAINT "notification_preferences_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_notifications" ADD CONSTRAINT "user_notifications_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ecl_run_review_events" ADD CONSTRAINT "ecl_run_review_events_run_id_ecl_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."ecl_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lease_actual_payments" ADD CONSTRAINT "lease_actual_payments_close_id_lease_close_runs_id_fk" FOREIGN KEY ("close_id") REFERENCES "public"."lease_close_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lease_books" ADD CONSTRAINT "lease_books_lease_id_leases_id_fk" FOREIGN KEY ("lease_id") REFERENCES "public"."leases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lease_documents" ADD CONSTRAINT "lease_documents_lease_id_leases_id_fk" FOREIGN KEY ("lease_id") REFERENCES "public"."leases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lease_import_rows" ADD CONSTRAINT "lease_import_rows_batch_id_lease_import_batches_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."lease_import_batches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lease_journal_lines" ADD CONSTRAINT "lease_journal_lines_batch_id_lease_journal_batches_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."lease_journal_batches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lease_versions" ADD CONSTRAINT "lease_versions_lease_id_leases_id_fk" FOREIGN KEY ("lease_id") REFERENCES "public"."leases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ix_accounts_user_id" ON "accounts" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "ix_password_reset_tokens_user_id" ON "password_reset_tokens" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "ix_refresh_tokens_session_id" ON "refresh_tokens" USING btree ("session_id");--> statement-breakpoint
CREATE INDEX "ix_refresh_tokens_family" ON "refresh_tokens" USING btree ("token_family_id");--> statement-breakpoint
CREATE INDEX "ix_refresh_tokens_user_id" ON "refresh_tokens" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "ix_sessions_user_id" ON "sessions" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "users_email_active_idx" ON "users" USING btree ("email") WHERE deleted_at IS NULL;--> statement-breakpoint
CREATE INDEX "ix_verification_tokens_identifier" ON "verification_tokens" USING btree ("identifier");--> statement-breakpoint
CREATE INDEX "ix_verification_tokens_user_id" ON "verification_tokens" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "ix_invitations_tenant_id" ON "invitations" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "ix_member_service_roles_tenant_id" ON "member_service_roles" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "memberships_tenant_idx" ON "tenant_memberships" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "memberships_user_idx" ON "tenant_memberships" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "tenants_slug_active_idx" ON "tenants" USING btree ("slug") WHERE deleted_at IS NULL;--> statement-breakpoint
CREATE INDEX "ix_workspace_notes_tenant_id" ON "workspace_notes" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "ix_workspace_security_policy_tenant_id" ON "workspace_security_policy" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "ix_access_requests_scope_status" ON "access_requests" USING btree ("scope","status");--> statement-breakpoint
CREATE INDEX "ix_access_requests_tenant_id" ON "access_requests" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "ix_entitlements_tenant_id" ON "entitlements" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "ix_request_events_request_id" ON "request_events" USING btree ("request_id");--> statement-breakpoint
CREATE INDEX "ix_usage_counters_tenant_id" ON "usage_counters" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "engine_versions_is_current_idx" ON "engine_versions" USING btree ("is_current");--> statement-breakpoint
CREATE INDEX "impersonation_platform_active_idx" ON "impersonation_sessions" USING btree ("platform_user_id","is_active");--> statement-breakpoint
CREATE INDEX "impersonation_target_tenant_idx" ON "impersonation_sessions" USING btree ("target_tenant_id");--> statement-breakpoint
CREATE INDEX "ix_support_sessions_tenant_id" ON "support_sessions" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "ix_email_outbox_status" ON "email_outbox" USING btree ("status");--> statement-breakpoint
CREATE INDEX "ix_email_outbox_status_created" ON "email_outbox" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "ix_user_notifications_tenant_id" ON "user_notifications" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "ix_user_notifications_user_created" ON "user_notifications" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "ix_user_notifications_user_id" ON "user_notifications" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "audit_created_at_idx" ON "audit_logs" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "audit_action_idx" ON "audit_logs" USING btree ("action");--> statement-breakpoint
CREATE INDEX "audit_tenant_id_idx" ON "audit_logs" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "audit_actor_action_time_idx" ON "audit_logs" USING btree ("actor_id","action","created_at");--> statement-breakpoint
CREATE INDEX "audit_actor_idx" ON "audit_logs" USING btree ("actor_id");--> statement-breakpoint
CREATE INDEX "audit_resource_idx" ON "audit_logs" USING btree ("resource_type","resource_id");--> statement-breakpoint
CREATE INDEX "ix_files_tenant_id" ON "files" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "ix_outbox_pending" ON "outbox" USING btree ("sent_at","run_at") WHERE sent_at IS NULL;--> statement-breakpoint
CREATE INDEX "ecl_collateral_types_tenant_idx" ON "ecl_collateral_types" USING btree ("tenant_id");--> statement-breakpoint
CREATE UNIQUE INDEX "ecl_collateral_types_tenant_name_unique_idx" ON "ecl_collateral_types" USING btree ("tenant_id","name") WHERE deleted_at IS NULL;--> statement-breakpoint
CREATE INDEX "ecl_ead_results_run_idx" ON "ecl_ead_results" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "ecl_ead_results_tenant_idx" ON "ecl_ead_results" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "ecl_ead_results_run_loan_idx" ON "ecl_ead_results" USING btree ("run_id","loan_id");--> statement-breakpoint
CREATE INDEX "ecl_ead_results_run_segment_idx" ON "ecl_ead_results" USING btree ("run_id","segment");--> statement-breakpoint
CREATE INDEX "ecl_lgd_results_run_idx" ON "ecl_lgd_results" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "ecl_lgd_results_run_tenant_idx" ON "ecl_lgd_results" USING btree ("run_id","tenant_id");--> statement-breakpoint
CREATE INDEX "ecl_lgd_results_tenant_idx" ON "ecl_lgd_results" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "ecl_loan_summaries_run_segment_idx" ON "ecl_loan_summaries" USING btree ("run_id","segment");--> statement-breakpoint
CREATE INDEX "ix_ecl_loan_summaries_run_id" ON "ecl_loan_summaries" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "ix_ecl_loan_summaries_tenant_id" ON "ecl_loan_summaries" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "ecl_output_artifacts_run_idx" ON "ecl_output_artifacts" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "ecl_output_artifacts_tenant_idx" ON "ecl_output_artifacts" USING btree ("tenant_id");--> statement-breakpoint
CREATE UNIQUE INDEX "ix_ecl_pd_observation_snapshots_run_id" ON "ecl_pd_observation_snapshots" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "ix_ecl_pd_observation_snapshots_tenant_id" ON "ecl_pd_observation_snapshots" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "ecl_pd_results_run_idx" ON "ecl_pd_results" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "ecl_pd_results_tenant_idx" ON "ecl_pd_results" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "ecl_pd_results_run_segment_idx" ON "ecl_pd_results" USING btree ("run_id","segment");--> statement-breakpoint
CREATE INDEX "ix_ecl_run_exceptions_run_id" ON "ecl_run_exceptions" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "ix_ecl_run_exceptions_tenant_id" ON "ecl_run_exceptions" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "ix_ecl_run_review_events_run_id" ON "ecl_run_review_events" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "ix_ecl_run_review_events_tenant_id" ON "ecl_run_review_events" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "ecl_run_uploads_run_idx" ON "ecl_run_uploads" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "ecl_run_uploads_tenant_idx" ON "ecl_run_uploads" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "ecl_runs_tenant_idx" ON "ecl_runs" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "ecl_runs_tenant_created_idx" ON "ecl_runs" USING btree ("tenant_id","created_at");--> statement-breakpoint
CREATE INDEX "ecl_runs_tenant_status_idx" ON "ecl_runs" USING btree ("tenant_id","status");--> statement-breakpoint
CREATE INDEX "ecl_segments_tenant_idx" ON "ecl_segments" USING btree ("tenant_id");--> statement-breakpoint
CREATE UNIQUE INDEX "ecl_segments_tenant_name_unique_idx" ON "ecl_segments" USING btree ("tenant_id","name") WHERE deleted_at IS NULL;--> statement-breakpoint
CREATE INDEX "ix_ecl_templates_tenant_id" ON "ecl_templates" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "ix_ecl_thresholds_tenant_id" ON "ecl_thresholds" USING btree ("tenant_id");--> statement-breakpoint
CREATE UNIQUE INDEX "ecl_thresholds_tenant_uniq" ON "ecl_thresholds" USING btree ("tenant_id") WHERE deleted_at IS NULL;--> statement-breakpoint
CREATE INDEX "ix_ecl_validation_jobs_run_id" ON "ecl_validation_jobs" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "ix_ecl_validation_jobs_tenant_id" ON "ecl_validation_jobs" USING btree ("tenant_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_ecl_validation_jobs_active" ON "ecl_validation_jobs" USING btree ("run_id","scope") WHERE status IN ('queued','running');--> statement-breakpoint
CREATE INDEX "ix_lease_actual_payments_close_id" ON "lease_actual_payments" USING btree ("close_id");--> statement-breakpoint
CREATE INDEX "ix_lease_actual_payments_tenant_id" ON "lease_actual_payments" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "ix_lease_alerts_sent_tenant_id" ON "lease_alerts_sent" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "ix_lease_books_tenant_id" ON "lease_books" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "ix_lease_close_runs_tenant_id" ON "lease_close_runs" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "ix_lease_counterparties_tenant_id" ON "lease_counterparties" USING btree ("tenant_id");--> statement-breakpoint
CREATE UNIQUE INDEX "lease_cp_tenant_name_uq" ON "lease_counterparties" USING btree ("tenant_id",lower("name"));--> statement-breakpoint
CREATE INDEX "ix_lease_documents_lease_id" ON "lease_documents" USING btree ("lease_id");--> statement-breakpoint
CREATE INDEX "ix_lease_documents_tenant_id" ON "lease_documents" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "ix_lease_import_batches_tenant_id" ON "lease_import_batches" USING btree ("tenant_id");--> statement-breakpoint
CREATE UNIQUE INDEX "lease_imports_committed_sha_uq" ON "lease_import_batches" USING btree ("tenant_id","sha256") WHERE status = 'committed';--> statement-breakpoint
CREATE INDEX "ix_lease_import_rows_batch_id" ON "lease_import_rows" USING btree ("batch_id");--> statement-breakpoint
CREATE INDEX "ix_lease_import_rows_tenant_id" ON "lease_import_rows" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "ix_lease_journal_batches_tenant_id" ON "lease_journal_batches" USING btree ("tenant_id");--> statement-breakpoint
CREATE UNIQUE INDEX "lease_batches_erp_ref_uq" ON "lease_journal_batches" USING btree ("tenant_id","erp_ref") WHERE erp_ref IS NOT NULL;--> statement-breakpoint
CREATE INDEX "ix_lease_journal_lines_batch_id" ON "lease_journal_lines" USING btree ("batch_id");--> statement-breakpoint
CREATE INDEX "ix_lease_journal_lines_lease_id" ON "lease_journal_lines" USING btree ("lease_id");--> statement-breakpoint
CREATE INDEX "ix_lease_journal_lines_tenant_id" ON "lease_journal_lines" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "ix_lease_periods_tenant_id" ON "lease_periods" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "ix_lease_posted_balances_tenant_id" ON "lease_posted_balances" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "ix_lease_saved_views_tenant_id" ON "lease_saved_views" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "ix_lease_setup_versions_tenant_id" ON "lease_setup_versions" USING btree ("tenant_id");--> statement-breakpoint
CREATE UNIQUE INDEX "lease_setup_one_pending" ON "lease_setup_versions" USING btree ("tenant_id","kind") WHERE status = 'in_review';--> statement-breakpoint
CREATE INDEX "ix_lease_versions_lease_id" ON "lease_versions" USING btree ("lease_id");--> statement-breakpoint
CREATE INDEX "ix_lease_versions_tenant_id" ON "lease_versions" USING btree ("tenant_id");--> statement-breakpoint
CREATE UNIQUE INDEX "lease_versions_one_pending" ON "lease_versions" USING btree ("lease_id") WHERE status IN ('draft', 'in_review', 'returned');--> statement-breakpoint
CREATE INDEX "ix_leases_tenant_id" ON "leases" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "leases_tenant_updated_idx" ON "leases" USING btree ("tenant_id","updated_at");