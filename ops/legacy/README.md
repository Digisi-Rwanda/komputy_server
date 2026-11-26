# Legacy DB migration

One-off copy of the old Komputy database (`public` better-auth web app + `engine` alembic schema) into the new
drizzle schema. IDs (ULIDs) and R2 storage paths are copied unchanged, so FKs and bucket keys still line up.

## Run

1. Apply the new migrations to an empty DB: `cd api && DATABASE_URL=<target> npx tsx src/migrate.ts`
2. `uv run ops/legacy/migrate_legacy.py --source <legacy url> --target <target url>`

It runs in one target transaction, refuses a target that already has users or tenants, prints source vs
target row counts, checks per-run ECL sums, run status/totals and membership links, and rolls back with
exit 1 on any mismatch.

## Mapping

Same-named columns are copied; renames are listed in `MAP` in the script.

- users, auth_accounts -> accounts, tenants, tenant_memberships, entitlements, user_notifications: 1:1
- member_service_roles: `tenant_id` filled from the membership
- audit_logs: `event_type` -> `action`, `user_id` -> `actor_id`; stored unchained (`chain_seq` null), so the
  new hash-chain verifier ignores them
- engine.engine_versions -> engine_versions: new ULID id, `is_current` = promoted, empty changelog
- engine.runs, segments, uploads, validation_jobs, pd/lgd/ead results, loan summaries, run_exceptions,
  output_artifacts, pd_observation_snapshots -> `ecl_*` tables; pd_validation_thresholds -> ecl_thresholds.
  Run status text is cast to the `ecl_run_status` enum; an unknown value aborts the run.
- users with `is_platform_admin` or `platform_role` -> `staff` (role admin/sales/support, else admin)

## Skipped

Transient or superseded: auth_sessions, auth_jwks, auth_two_factor (empty), email_outbox, web_migrations,
procrastinate_* queue tables, engine.outbox_events, engine.alembic_version. Users log in again after cutover.

## Passwords and 2FA

Legacy hashes live in `auth_accounts.password` as argon2id (m=65536, t=3, p=4), the same parameters the new
API verifies against `accounts.password`, so existing passwords keep working and no reset is needed.
If a future dump has a non-argon2 hash, set that `accounts.password` to NULL: the API then fails the login
closed and the user recovers with the forgot-password flow.
No legacy user had TOTP enabled, so nothing is copied to `two_factor`. Had there been any, the old secrets
were encrypted with the old app key and could not be re-encrypted without it; such users would enroll again.
