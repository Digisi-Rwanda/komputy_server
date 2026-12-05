
## N2 (ecl.*)

Code works without these today (shortcuts marked in code); each one removes a shortcut.

1. `ecl_runs.ref varchar(16)` + `unique(tenant_id, ref)`: display id `RUN-0142` (UI routes/labels). Today `modules/ecl/shared.ts` derives it with `row_number()` by creation order, so the seed cannot pin `RUN-0142`. N2 then sets it on insert (`max+1` under the run tx).
2. `ecl_runs.assigned_reviewer_id varchar(26)`: reviewer picked at submit. Today it shares `reviewed_by_user_id` until sign-off.
3. `ecl_runs.description text`: wizard "description" field (currently dropped).
4. `ecl_segments.source text not null default 'manual'` (`manual|data`) + `first_seen_run_id varchar(26)`: setup UI shows source/first seen. Today always `manual`.
5. `ecl_collateral_types.is_active boolean not null default true`: setup UI toggles collateral types.
6. (optional) `ecl_runs.settings jsonb`: thresholds + collateral snapshot at compute, so Methodology shows historic values instead of current ones.

**Applied by N1** (migration `0005_n2_ecl_requests`): 1 `ecl_runs.ref` + unique index `(tenant_id, ref)`, 2 `assigned_reviewer_id`, 3 `description`, 4 `ecl_segments.source` (default `manual`) + `first_seen_run_id`, 5 `ecl_collateral_types.is_active`, 6 `ecl_runs.settings jsonb`.

## N3 (leases.*)

1. `lease_saved_views.shared boolean not null default false`: "Share with workspace" on saved register views. Today the
   flag rides in the saved `query` string as `shared=1` (`modules/leases/register/leases-register.service.ts`
   `isShared`/`withShared`, marked shortcut). Migration backfill: `update lease_saved_views set shared = true,
   query = regexp_replace(...)` is optional; the code can read both. N3 then filters `user_id = me or shared`.

**Applied** (migration `0006_n3_saved_view_shared`): N3 1 `lease_saved_views.shared boolean not null default false` (no backfill; code reads both).

**Applied by agent F:** `0008_ecl_lgd_detail` (`ecl_lgd_results.detail jsonb`), `0009_ecl_exports_thresholds_version` (`ecl_exports` table; `ecl_thresholds.version`, `changed_by_user_id`). `ecl_exports` has no RLS policy (like files/outbox); every query filters tenant_id.
