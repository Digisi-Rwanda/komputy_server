# Komputy backend

IFRS 9 ECL and IFRS 16 leases backend. Read `CONVENTIONS.md` before touching code.

## Architecture

| Process | Code | Role |
| --- | --- | --- |
| API | `api/` `dist/main.js` | NestJS 11 on Fastify, HTTP + SSE, drizzle over Postgres |
| nest-worker | `api/` `dist/worker.js` | BullMQ queues `critical`, `default`, `bulk`: outbox relay, email, crons |
| py-ecl-io | `workers/` `komputy-worker --queues ecl-io` | ECL validate, preview, workbooks, reports |
| py-ecl-calc | `workers/` `komputy-worker --queues ecl-calc` | ECL compute (concurrency 1) |
| py-leases | `workers/` `komputy-worker --queues leases` | IFRS 16 calculate, imports, close, reports |

Shared infra: Postgres 17 (schema and migrations owned by drizzle in `api/src/db`; Python only reflects), Redis 7
(BullMQ with `noeviction`, rate limits, realtime, worker heartbeats), S3 compatible storage (MinIO locally,
Cloudflare R2 in production; browsers use presigned URLs) and mail (Mailpit locally, Resend in production).
Job contracts live in `contracts/`.

## Local dev

Needs Docker, Node 22 (`.nvmrc`), and uv. The web app is expected at `../komputy_web`.

```sh
make install   # npm ci + uv sync
make up        # infra (waits for healthy), .env from .env.example + JWT keys, migrations, then api, workers and web
make seed      # optional demo data (refuses NODE_ENV=production)
make down      # stop infra; make reset also drops the volumes
make test      # vitest + pytest (integration tests need the compose infra)
```

Ports: API 4100, web 3000, Postgres 5450, Redis 6450, MinIO 9050 (console 9051), Mailpit SMTP 1050 (UI 8050).
Health: `GET /health` (liveness) and `GET /health/ready` (db, redis, s3, worker heartbeats, queue counts).

## Environment

`.env.example` lists every variable with local defaults; the API validates its env at boot (`api/src/core/config/env.ts`)
and the workers do too (`workers/src/komputy_workers/runtime/config.py`). With `NODE_ENV=production` the API requires
`WEB_ORIGIN`, `APP_URL` (not localhost), `MAIL_FROM`, `RESEND_API_KEY` and `JWT_PRIVATE_KEY` (the public key is derived
when `JWT_PUBLIC_KEY` is empty), and the workers require every connection setting (`DATABASE_URL`, `REDIS_URL`, `S3_*`).

## Deploy (Render)

Native runtimes, no Dockerfiles. The API is a web service (root `api`, build `npm ci && npm run build`, pre-deploy
`node dist/migrate.js`, start `node dist/main.js`, health check `/health`); the nest-worker is a background worker from
the same root (start `node dist/worker.js`); each Python worker is a background worker (root `workers`, build
`pip install uv && uv sync --frozen --no-dev`, start `.venv/bin/komputy-worker --name <name> --queues <queue> --concurrency <n>`).
All services share one Render Postgres, one Key Value instance (`maxmemory-policy noeviction`), the R2 bucket
`komputy-prod` (`S3_REGION=auto`) and the same `BULLMQ_PREFIX`. `TRUST_PROXY` defaults to true in production since Render
terminates TLS, and `RENDER_GIT_COMMIT` is used as the version when `GIT_SHA` is unset.
