# API gaps (frontend rewire, W3)

## Leases

- `GET /leases/register`: no paging (`limit`/`cursor`) and no total; the register pages client side over the full list. **Done (N3):** `page` (1-based) + `pageSize` (default 50, max 500) and `total`; no `page` returns the whole filtered list (CSV export). Register pages server side.
- Saved views: `ViewDto` has no `shared` flag; the "Share with workspace" switch in the save popover is not persisted. **Done (N3):** `shared` on save; views list returns own + shared views with `shared`/`mine`; only the owner can delete. Flag is stored in the query string until `lease_saved_views.shared` lands (SCHEMA_REQUESTS N3-1).
- No bulk submit (`POST /leases/register/submit` with ids + approver); the register's bulk Submit loops `/:id/submit` and sends every draft to the first eligible reviewer. **Done (N3):** `POST /leases/register/submit {items:[{id,rev}], approverId, note}` → `{submitted, failed}`; register has a reviewer picker.
- No approvers endpoint for non-admins; reviewers come from `GET /leases/setup` `members` filtered by role (reviewer/poster/administrator). **Done (N3, no new endpoint):** `GET /leases/setup` already returns `members` to every leases viewer; register bulk submit and import submit now use a reviewer picker over it.
- `GET /leases/reports/portfolio` and `GET /:id/schedule` are typed `record<unknown>`; the UI types them from `workers/leases/reports.py`. Please give them real Zod outputs. **Done (N3):** `PortfolioOut` and `ScheduleOut` are real Zod outputs.
- Portfolio `expiries` rows carry the lease code, not the id; the UI maps code → id through `register[]`. Return `[id, code, ...]`. **Done (P2/N3):** rows are `[id, code, name, counterparty, end, liability]`; overview links by id.
- Lease detail (`GET /:id`) has no current liability/ROU/rate; the UI reads them from the schedule row at the open period or the version's `calculated`. A `current: { liability, rou, rate }` block would avoid fetching the schedule on the summary tab. **Won't do:** the summary tab needs the schedule anyway (first row, next payment), so a `current` block wouldn't save the fetch.
- `PATCH /:id` version `assessment.options[].rationale` and `exemptionRationale` are required by the engine; the wizard added one "Rationale" field reused for all of them. Per-option rationale fields would need UI + API agreement. **Won't do (matches original):** the original wizard also uses one rationale for all of them.
- Wizard: there's no "implicit rate" input path in the UI yet (API supports `source: "implicit"`). **Won't do (matches original):** the original shows "implicit" disabled too.
- Every autosave in the wizard in manual-rate mode re-posts `/rate-override` (audit noise). A `PATCH` that accepts `rate` with source `override` + reason would let one call do it. **Done (N3):** the wizard posts `/rate-override` only when value/reason change, and the API no-ops (no write, no audit) on an unchanged override.
- Close: no per-step "who" (assignee) field; the UI still shows the static role labels. Payment resolution only offers "accepted" from the UI (accrue/event/not_lease need a picker). **Won't do (matches original):** no assignee in the original; accrue/event/not_lease need a note dialog, the original UI had no resolution picker either.
- Close: no realtime event when `generate` finishes other than `leases.close.generated` (journals list is now also invalidated on it). **Done:** `leases.close.generated` invalidates close + journals (no further event needed).
- Reports: `POST /leases/reports` returns only `{queued:true}` (no file id). The UI asks the user to click Download again once the file shows up in `GET /leases/reports`. A `leases.report.ready` event would let the UI auto-download. **Done (N3/P2):** returns `{queued, fileId}`; the worker writes the file under that id and publishes `leases.report.ready {fileId, kind, period}`; the UI waits for it and downloads.
- Imports: `progress` scale (0-1 vs 0-100) isn't documented; the UI assumes 0-100. **Done (N3):** integer percent 0-100 of the current stage (documented in `ImportOut`).
- Journals: reversal batches are status `posted` + type `reversal`; the web keyed its "Reversal" badge on status. **Done (web):** badge reads the type.

## Platform

- `GET /platform/health`: no latency series (p50/p95 per hour) and no incidents list. Health page shows those panels empty. **Done (W4):** `latency[]` (p50/p95 ms per UTC hour, 24 h, sampled by an `onResponse` hook in main.ts into Redis `lat:<hour>`) and `incidents[]` (`[when, what, Ongoing|Resolved]`, tracked from probe transitions); Health page charts them.
- `GET /platform/audit`: filters are by `actorId`/`tenantId`, but rows only carry `actor` name and `wsId`; no `actorId` on rows, so the staff filter stays client-side over the loaded page (limit 500). Add `actorId` to rows. **Done (G):** rows carry `actorId`; web `AuditRow` type updated (filter still client-side).
- No realtime event for support-session approve/deny reaching staff; console polls the workspace detail every 5 s while a request is pending. Emit e.g. `platform.support.updated` to the requesting staff. **Done (W4):** `decideSupport` emits `platform.support.updated {tenantId, id, status}` to the staff user; web invalidates the workspace detail, polling removed.
- `GET /platform/requests`: "Won (30 days)" column had a historical count; the API only returns current leads, so the column counts what is listed. **Done (W4):** column renamed "Won" (the original also showed no real 30-day history).
- `CreateWorkspaceDto.country` is free text; UI offers a fixed list of 5 countries (no countries endpoint). **Won't fix (W4):** the original uses the same fixed list.

## From W1 fork C (account, hub, shell, locked)

- Hub leases card: no endpoint returning portfolio totals `{ liability, rou }` (decimal strings) plus current close progress `{ label, step, of }`. `GET /api/leases/reports/portfolio` is typed `record<unknown>`. Hub shows the card's empty state for now. **Done (W4):** hub card reads the leases endpoints that exist (`/leases/close/periods`, `/leases/reports/portfolio`, `/leases/close/:period`) in the web; no new endpoint. Verified W5: `LeasesHubCard` in hub/product-hub.tsx renders liability/ROU/close step; the empty state only shows when the portfolio has no leases.
- Session: `supportSession` is only a boolean. The support banner needs `{ by, until, approvedBy }` for the live session (members can't read `/workspaces/current/security`). **Done (W4):** session `supportSession` is now `{ by, until (ISO), approvedBy } | null`; banner uses it.
- Ask-admin: `POST /api/access-requests/ask-admin` has no recipient field, but the UI lets the member pick an admin. Members also can't list members (`GET /api/members` is admin-only?), so the picker falls back to "Workspace admins". **Done (W5):** `GET /api/access-requests/locked/:service` returns `admins: {id, name}[]`; `POST /ask-admin` takes optional `adminId` (must be an active workspace owner/admin, else 400) and notifies only that admin; without it every admin is notified. Picker offers "Workspace admins" (all) plus each admin.
- Locked page "requested" state: no request ref/date for an existing pending request (entitlement state `requested` only), so the notice shows no ref. **Done (W4):** the same endpoint returns `pending: { ref, at } | null` (own open member request, or open platform request); the notice shows ref + date.

## W1 (auth, onboarding, admin, activity)

- GET /api/workspaces: no `lastOpenedAt` per workspace (picker showed "Opened today"). **Won't fix (W4):** the picker no longer shows it; the original showed the role there too.
- No endpoint to create the onboarding sample run (sample-run.tsx fakes the delay, then PATCHes onboarding). **Done (W4):** dead `onboarding/sample-run.tsx` removed; `ecl/sample.tsx` (POST /api/ecl/sample) now sets onboarding `sampleRun` and marks `ecl-first-run` done.
- Sign-up `fye` is sent as `MM-DD`; confirm the backend accepts it like `fiscalYearEnd`. **Done (W4):** confirmed, `fiscalYearEnd()` in workspaces/shared.ts accepts `MM-DD` or a month.
- Members list: an invited member's `id` must be the invitation id for `/members/invites/:id` resend/revoke; confirm, or add `inviteId`. **Done (W4):** the API strips the `inv:` prefix, so the list row id works for resend/revoke.
- Audit events have no `ip`, `requestId` or before/after; the detail panel derives them. Also no total count. **Done (W4):** rows carry `actorId`, `requestId`, `ip` (masked hash), `userAgent`, `before`, `after`; page has `total` (unfiltered; /activity hides ip/userAgent). Detail panel uses them.
- Waitlist request state isn't returned by /entitlements/services (the "On waitlist" mark is lost on reload). **Done (W4):** `GET /entitlements/services` returns `waitlist: string[]` (service ids).
- /workspaces/current has no display code ("WS · KIVU 01"); the UI derives it from the id. **Done (W4):** web shows `WS · <SLUG>` from `/workspaces/current` `slug`, as the original.
- Invites: one service-role set per call; the UI can't set roles per invitee. **Done (W4):** `PATCH /members/inv:<id>/service-role` and `/workspace-role` update the pending invite; role selects are enabled on invited rows.

## ECL (W2)

- `POST /ecl/runs` / `PATCH /ecl/runs/:id`: no `description` field. The wizard's Description box is kept in the tab only. **Done (G):** `description` on create/PATCH and run detail; wizard sends it.
- PD preview: `POST /ecl/runs/:id/pd-preview` writes `ecl_pd_observation_snapshots`, but no GET reads it. The wizard shows the matrices from the PD validation job result (`result.pd_preview`) instead and does not call pd-preview. **Done (W2):** `GET /ecl/runs/:id/pd-preview` returns the stored snapshot (`status: none|ready`, `payload` = `PdPreview`); the wizard's PD preview tab falls back to it and offers "Build PD preview" (POST, then polls).
- LGD/EAD validation `result.preview` has no documented UI shape (collateral allocation, treatment), so the wizard's preview tab still shows an info banner for those two.
- Exceptions: `ExceptionRow` has no input-row snapshot and no acknowledgement. The detail sheet's "Input row" and "Acknowledgement" sections were removed. **Done (W2):** the sheet shows "Input row" (dataset, loan, customer, field = value from the existing row fields) and "Acknowledgement" with the original's fallback text (the original engine stores no acknowledgement either). CSV export now uses `ecl.report` kind `exceptions` (server side, full register).
- Collateral types: there is no `active` flag and no "used in last run" amount (`usedUsd`). The column reads "None" and the status is always Active.
- Setup "Templates & defaults": there is no endpoint for the default currency, default reviewer or self-approval. That form still only saves locally (toast). **Done (W2):** `GET/PUT /ecl/setup/defaults` (`{currency, reviewerId}` + eligible `reviewers`), stored as one `ecl_templates` row of kind `DEFAULTS` (`mapping`), audited `ecl.setup.defaults`. New runs take the default currency; the submit dialog preselects the default reviewer. Self-approval stays disabled as in the original.
- Runs: you can't duplicate a run that hasn't been computed (`rerun` needs a computed run). The runs table dropped "Duplicate as new run" and kept "Rerun". **Done (W2):** `POST /ecl/runs/:id/duplicate` (any status, ecl.prepare, quota as create) makes a draft with the source's settings and no inputs; the row menu has "Duplicate as new run" again.
- Runs list: there are no server filters for year or creator, and `q`/`status` don't cover what the table filters on. The web pages through `GET /ecl/runs` (limit 200 per page, up to 1,000 runs) and filters on the client. **Done (W2):** `GET /ecl/runs` takes `year`, `creator` (user ids), `status`, `q`, `not` (IS NOT per key) and `offset`, and returns `total` + `facets` (year, creator, status counts). The table pages on the server; Export fetches every matching run on demand. Status facet counts use the stored status (a ready draft counts as draft).
- Report/bundle readiness reaches the browser only as the realtime `ecl.report.ready` / `ecl.bundle.ready` event. If it doesn't arrive within 2 minutes, the user is pointed to Recent exports (`GET /ecl/reports/exports`). A `GET /ecl/runs/:id/reports/:jobId` status endpoint would remove the dependency on the stream. **Done (W2):** report/bundle POSTs return `jobId`; `GET /ecl/runs/:id/reports/:jobId` gives `pending|ready|failed` + `fileId`. The web races the realtime event against 3 s polling of it (up to ~5 min).
- Review: `ReviewOut.events` (review history) isn't shown anywhere yet. The audit tab uses `GET /runs/:id/audit`.
- Review: a reviewer who prepared the run saw a disabled sign-off bar with no way to submit. **Done (W2):** they get the preparer bar (submit to another reviewer); sign off stays refused by the API (segregation_of_duties).
- Methodology tab: the released date of the engine version isn't in `Methodology`, so the UI still shows the hard-coded "14 Aug 2026".

## Agent G (backend fixes, not from the list above)

- **Done:** ecl.validate fills `sha256`, `sheet_count`, `row_count` on `ecl_run_uploads` from the S3 bytes.
- **Done:** workers version 0.1.0 (pyproject; heartbeat reads package metadata, so the worker image must be reinstalled/rebuilt).
- **Done:** `ctx.progress` bumps `ecl_runs.updated_at`; compute already set `finished_at` / `updated_at`.
- **Done:** run creation assigns `ref = RUN-NNNN` (greatest of count and max existing + 1, per tenant).
- **Done:** `usage_counters` bumped on ECL run create (`ecl/runs/YYYY-MM`) and lease initial-version approval (+1) / approved termination (-1) (`leases/active_leases/all`).
- **Done (W5, superseded):** the items above were closed by later agents; Platform / W1 / fork C Done claims re-checked against code in W5.

## W5 (remaining ECL gaps)

- LGD/EAD validation preview: wizard showed an info banner. **Done:** the data step's Allocation preview / Treatment tab renders the validation job's `result.preview` (`LgdPreviewOut`: collateral parameters + allocation; `EadPreviewOut`: stage summary + treatment), capped rows with a "showing N of M" note. (The original web only showed the banner.)
- Collateral types: no active flag or "Used in last run". **Done:** `CollateralOut` has `isActive` and `usedLastRun` (decimal string or null); `PATCH /ecl/setup/collateral-types/:id` accepts `isActive`. Compute writes `ecl_runs.settings.collateralUsed` (collateral value per type over included loans); setup reads it from the latest computed run (matched like the engine, case/space-insensitive). Inactive types are left out of `collateral_parameters`, so compute treats their column as 0 with a parameters exception. Runs computed before this show "None" until recomputed.
- Review history (`ReviewOut.events`) wasn't shown. **Done:** run detail Audit tab shows a "Review history" list (who, action, when, comment) above the audit timeline.
- Methodology engine release date was hard coded. **Done:** `Methodology.releaseDate` from `engine_versions` (service `ecl`, run's engine version); "Not recorded" when missing.

## Agent F (INTEGRATION_PLAN §6 + G1–G17)

- **N1 Done:** `GET /ecl/runs/:id/lgd/loans?coverage=none|partial|full&q&cursor&limit` → `{rows[{id, customer, segment, stage, outstanding, eir, discountedCollateral, coverage, band}], next, total, counts{none, partial, full}}`; `GET …/lgd/loans/:loanId` adds `reportingDate, customerExposure, proportion, lgw, detailStored, collateral[{type, value, allocated, haircut, years, factor, discounted}]`. Per-loan detail is a new `ecl_lgd_results.detail` jsonb (migration 0008) written by `persist.lgd_detail`; runs computed before it have `detailStored: false`.
- **N2 Done:** `GET /ecl/runs/:id/ead/loans/:loanId` → loan header + `steps[{m, date, sinceOrigination, instalment, balance, missed, ead, pd, pdRule, cureRate, collateral, lgw, lgd, loss, df, discounted}]`.
- **N3 Done:** `POST /ecl/runs/:id/compute/cancel` (ecl.prepare) → `ComputeOut`. Queued: failed now; running: `engine_progress.cancel`, the worker stops before its next stage (`EC-CANCEL`, "Cancelled by <name> before the <stage> stage."). 409 `run_not_computing` otherwise.
- **N4 Done:** `GET /ecl/runs/:id/segments/:segment/pd-history?offset&limit` → `{segment, available, total, counts{EC-16, EC-17}, rows[{id, month, monthKey, from, to, final, flag}]}` from the PD observation snapshot. No outstanding amount (the snapshot doesn't store it).
- **N5 Not needed:** `/ecl/compare` takes any two runs.
- **N6 Done:** `GET /leases/dashboard` (shape agreed with the web adapter `DashboardDto`).
- **N7 Done:** `POST /members/:id/reset-mfa` (members.manage, step-up): removes the authenticator, revokes sessions, emails, audits `member.mfa_reset`. Refuses self, owner (unless caller is owner), no MFA.
- **N8 Done:** `POST /workspaces/current/export` (workspace.update, step-up) → 202 `{queued, email}`; nest-worker `workspaces.export` (bulk) zips each tenant table as JSON (50k rows/table cap, see manifest.json) and emails a 7 day link.
- **N9 Done:** leases report kind `close_checklist` (PDF, built in Nest).
- **C1/C2/C4 Done:** reconciliation typed (`ReconCheck`); `loans/:loanId` has `rundown[{m, date, ead, pd, lgd, df, ecl}]`; review return/sign-off need step-up. C3/C5 not needed (C5 kept `failure.at` + `failure.affectedLoans`).
- **G1–G17 Done:** see the agent F report (exports paging/status via `ecl_exports`, thresholds versions, built-in templates, compare movers + 4x4 migration, report kind metadata, new UI hrefs + stored-link shim, invite `skipped[]`, activity `from/to`, trend `months`, `GET /entitlements/seats`, `GET /account/security-events`, session `ip`, session `policy.requireMfa`, leases lock/reopen/post step-up, close `paymentsTotal`, version `decidedBy{id,name}`).
