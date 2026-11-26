# Backend conventions (read before touching code)

`BACKEND_PLAN.md` is the source of truth for _what_ to build. This file covers _how_. If something here conflicts
with the plan, the plan wins. Report the conflict; don't invent a third way.

## Ownership

| Area                           | Owner     | Paths                                                                                                                                  |
| ------------------------------ | --------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| core, schema, contracts, infra | conductor | `api/src/core`, `api/src/db/schema`, `contracts/`, `infra/`, `workers/src/komputy_workers/runtime`                                     |
| auth … files                   | N1        | `api/src/modules/{auth,account,workspaces,members,catalog,entitlements,access-requests,onboarding,notifications,activity,audit,files}` |
| ecl.*                          | N2        | `api/src/modules/ecl/*`, `api/src/domain/ecl`                                                                                          |
| leases.*                       | N3        | `api/src/modules/leases/*`, `api/src/domain/leases`                                                                                    |
| platform                       | N4        | `api/src/modules/platform`                                                                                                             |
| Python ECL / leases            | P1 / P2   | `workers/src/komputy_workers/{ecl,leases,platform}` (not `domain/`)                                                                    |

Need a change in a path you don't own (a column, a job contract, a core helper)? Make the smallest change and
list it in your report. The conductor reconciles. Never edit `ecl/domain` or `leases/domain`: they are the approved
maths and must stay byte-identical, except for import paths.

## Module anatomy (`api/src/modules/<area>/`)

`<x>.module.ts` (HTTP), `<x>.worker.module.ts` (nest-worker), `<x>.controller.ts`, `<x>.service.ts`, `<x>.dto.ts`
(zod), `<x>.jobs.ts` (`@Job`/`@Cron`). Stubs already exist and are registered in `modules/index.ts`. Add a module
only in that file. Controllers stay thin: parse, call the service, return. Services own transactions. Pure rules
(state machines, quota, maker-checker) go in `api/src/domain/<area>`, with no Nest or DB, and get a vitest test.

## Endpoints: `@Route` on every handler

```ts
@Post(":id/compute")
@Route({ auth: "user", permission: "ecl.prepare", audit: "ecl.run.compute", out: RunOut })
compute(@Param("id") id: string, @Body() body: ComputeDto, @CurrentUser() u: SessionUser) { … }
```

- `auth`: `"public" | "user" | "staff"` (add `staff: ["admin"]` to narrow it). `permission` takes `policy.ts`
  actions; the route passes when any listed action is allowed. A new action means a new rule plus a row in
  `policy.test.ts`.
- `stepUp: true` is required for: transfer ownership, close workspace, reset another user's MFA, purge tenant,
  promote an engine version.
- Mutations (POST/PUT/PATCH/DELETE) are idempotent by default and need an `Idempotency-Key` header. Use
  `idempotent: false` only for sign-in, refresh and sign-out style routes.
- During a support session (`act` claim), writes are refused unless the route sets `supportOk: true`.
- Always set `out`. It strips unknown keys and types the OpenAPI document. DTOs are `class XDto extends dto(XSchema) {}`
  (`core/http/dto.ts`).
- The response envelope is added for you: `{success, message, errorType, data}`. Return plain data only.
- `limit: "auth"` (10/min) goes on credential endpoints. The defaults are 600/min reads and 60/min writes per IP and route.

## Errors

Throw `AppError(status, errorType, message, fields?)` or the helpers in `core/http/errors.ts`: `notFound`,
`forbidden`, `conflict`, `invalid({field: msg})`, `badRequest`, `unauthenticated`. `errorType` is a stable
snake_case code the web switches on (for example `run_not_ready` or `quota_exceeded`). Never throw raw `Error`
for an expected case, because it becomes a 500. Zod failures become 422 automatically.

## Database

- The schema lives in `api/src/db/schema/schema-*.ts`, with camelCase TS names and snake_case columns.
  Generate migrations with `npx drizzle-kit generate --name <what>` and never hand-edit generated SQL. RLS and
  other raw SQL go in a `--custom` migration.
- IDs come from `newId()` (ULID, varchar(26)). Timestamps are timestamptz.
- **Money and rates use `numeric`, never `double precision`.** The API returns them as strings
  (`decimal` zod type in `core/http/dto.ts`). JS never does arithmetic on money; only counts and percentages
  for display.
- Transactions: `this.tx.run(async (tx) => …)`. It sets `SET LOCAL app.tenant_id` from the caller's workspace,
  so RLS applies. `runAsSystem` (no tenant, sees every row) is only for crons, the staff console and the relay.
- **Tenant scoping:** every query on a tenant table goes through `tenantScoped(tx, table, tenantId)` from
  `core/db/tenant.ts`, or adds `eq(table.tenantId, …)` by hand when joining. Take `tenantId` from
  `SessionUser.tenantId`, never from the request body.
- Audit: call `this.audit.record(tx, { action, entity, entityId, before, after })` inside the business tx, as
  its last statement. `@Route({ audit })` is the convenience form, but it is not atomic with the tx.
- Optimistic concurrency, where a table has `version`: update `where version = expected`; zero rows means `conflict()`.

## Async work: outbox, then queue

Never call `QueueService.add` from a feature. Write the outbox row in the same tx as the business change:

```ts
await this.outbox.add(tx, {
  type: "ecl.compute",
  payload: { tenantId, runId, requestedBy: u.id, engineVersion },
});
```

- Job names that have a contract in `contracts/jobs/*.schema.json` are validated, and their queue comes from the
  contract. OutboxRelay moves the row to BullMQ within about 1 s, using jobId `ob_<outboxId>`.
- Routing:

  | Queue      | Consumer    | Jobs                                                                                                                                                                                   |
  | ---------- | ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | `critical` | nest-worker | `email.send` and auth mails                                                                                                                                                            |
  | `default`  | nest-worker | `notify.dispatch`, crons, realtime relay                                                                                                                                               |
  | `bulk`     | nest-worker | CSV and audit exports, row purges                                                                                                                                                      |
  | `ecl-io`   | Python      | `ecl.validate`, `ecl.pd_preview`, `ecl.workbooks`, `ecl.report`, `ecl.bundle`, `platform.purge_tenant`                                                                                 |
  | `ecl-calc` | Python      | `ecl.compute`, `ecl.sample_run`                                                                                                                                                        |
  | `leases`   | Python      | `leases.calculate`, `leases.event_preview`, `leases.import_validate`, `leases.import_commit`, `leases.generate_journals`, `leases.report`, `leases.verify_books`, `leases.alerts_data` |

- A Nest-only job without a contract passes `queue: "default" | "bulk" | "critical"` and has a
  `@Job("area.name")` method in `<x>.jobs.ts`. Crons use `@Cron("area.name", "<cron pattern>")`.
- New job contract: add `contracts/jobs/<name>.schema.json` (`queue`, `retry`, `payload`, `result`), then run
  `node contracts/gen.mjs`. That regenerates `api/src/contracts/jobs.ts` and
  `workers/src/komputy_workers/contracts.py`. Don't edit either generated file.
- Payloads carry ids only (`tenantId`, `runId`, `requestedBy` …), never data.
- `retry: false` (compute, import commit, journals) means one attempt. The user retries from the UI.
- Email: `mail.queue(tx, { to, template, data })` with a key from `core/mail/templates.ts`.

## Python jobs (`workers/src/komputy_workers/<area>/<job>.py`)

```python
@job("ecl.compute")
async def compute(payload: EclComputePayload, ctx: JobContext) -> dict:
    async with tenant_tx(payload.tenantId) as conn:      # SET LOCAL app.tenant_id
        runs = table("ecl_runs")                         # reflected from the Drizzle schema
        ...read inputs, await get_bytes(key)...
    await ctx.progress("pd", 25)                          # ecl_runs.engine_progress jsonb + realtime hint
    async with tenant_tx(payload.tenantId) as conn:
        ...write results + run status...
        await outbox_add(conn, "notify.dispatch", {...}, tenant_id=payload.tenantId)  # follow-ups, same tx
    await publish(payload.tenantId, "ecl.run.computed", {"runId": payload.runId})  # after commit
    return EclComputeResult(...).model_dump()
```

- Python never migrates. A missing column is the conductor's job (Drizzle).
- Write results and the status change in one transaction. Publish realtime only after commit.
- Expected failures raise `UserFacingError("EC-12", "message")`. These are not retried; the code and message
  reach the UI. Any other exception is a crash and gets retried if the contract allows it.
- Money and rates are written as `Decimal` (or the engine's exact numpy result) into `numeric` columns.
- Realtime event types are `<area>.<entity>.<event>`: `ecl.run.progress`, `ecl.run.computed`,
  `ecl.run.failed`, `leases.import.validated` and so on. The data is ids plus small status fields.

## Realtime (Nest)

`realtime.emit({ tenantId } | { userId }, "notifications.new", { id })` from a service, after commit. The web
listens on `/api/realtime/stream` (ticket from `GET /api/realtime/ticket`) and invalidates queries. Events are
hints, so the API stays the source of truth.

## Files

S3 keys come from `StorageService.key(tenantId, purpose, filename)`, which gives `t/<tenant>/<purpose>/<ulid>/<name>`.
Uploads use `presignPut` for files up to 8 MB and `createMultipart`/`completeMultipart` above that (20 MB cap).
Every upload gets a `files` row (`pending`, then `uploaded` after a `head()` check on complete). Downloads use
`presignGet`, but only after the service has checked that the caller may read that row.

## Naming

Routes are kebab-case under the module prefix (`/api/ecl/runs/:id/accept-warnings`). Audit actions and job names
are dotted lowercase (`ecl.run.sign_off`, `leases.import_commit`). `errorType` is snake_case. Tables are snake_case
plural, with an area prefix for ecl and leases.

## Tests (write them; the conductor runs the suites between phases)

- Nest domain: `api/src/domain/**/<x>.test.ts` (vitest, pure).
- Nest API: `api/test/<module>.test.ts` (vitest + supertest on a test DB). Cover the authz matrix,
  validation, idempotency and tenant isolation.
- Python: `workers/tests/jobs/test_<job>.py` (test Postgres + MinIO) and `workers/tests/golden/`.
  `tests/domain/` is copied and must stay green, unchanged.
- Don't run long suites, builds or the stack during your phase. A final `npx tsc --noEmit` / `uv run pyright` is fine.

## Shortcuts

Mark any deliberate limit as `// shortcut: <limit>, <when to upgrade>` (or `# shortcut:` in Python).

## Conductor decisions (binding)

- Workspace security settings: the **`tenants` columns are the source of truth**; do not use `workspace_security_policy` (N1 removes it from the schema and regenerates the migration).
- Staff: the **`staff` table** is the source of truth for platform roles (admin, sales, support); `users.is_platform_admin/platform_role` are not read (N1 removes them). TOTP lives in **`two_factor`** only (N1 removes the users TOTP columns).
- Only N1 edits `db/schema/*` and regenerates migrations (`npx drizzle-kit generate`); others ask N1 by leaving a note in `SCHEMA_REQUESTS.md` and keep working.
- Job contracts: **P1 owns `contracts/jobs/ecl.*`**, **P2 owns `leases.*` and `platform.*`**. They finalise payload/result fields FIRST (within their first steps) from the original engine code and run `node contracts/gen.mjs`. Nest agents enqueue using the generated zod types.
- `platform.purge_tenant` stays on `ecl-io`. P2 adds a system (tenantless) transaction helper for `leases.verify_books` / `leases.alerts_data`.
- Behaviour must match the originals exactly: product rules from `/home/moses/Desktop/Coding/Development/Komputy/komputy_web/src/{server,lib}` and engine services from `/home/moses/Desktop/Coding/Development/Komputy/komputy_server/src/komputy/apps`. Hierarchy: platform staff (owner/admin, sales, support) → workspace owner (the buying institution) → workspace admins → members with per service roles (ECL: viewer, analyst, reviewer; Leases: viewer, preparer, reviewer, poster), exactly as `domain/auth/policy.ts`.
- No test runs, builds or stack start during your work (one `npx tsc --noEmit` / `uv run python -c "import ..."` at the very end is allowed). The conductor tests everything at once.
