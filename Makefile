SHELL := /bin/bash
COMPOSE := docker compose -f infra/docker-compose.yml
.PHONY: install infra infra-down up down reset env migrate seed dev test types golden keys

install:
	cd api && npm ci
	cd workers && uv sync

infra:
	$(COMPOSE) up -d

infra-down:
	$(COMPOSE) down

# Whole local stack: infra (healthy), .env + JWT keys, migrations, then API, workers and the web app (../komputy_web).
up: env
	$(COMPOSE) up -d --wait
	$(MAKE) migrate
	{ cat Procfile.dev; echo 'web: cd ../komputy_web && API_URL=http://localhost:4100 npm run dev'; } > .Procfile.up
	uvx honcho -f .Procfile.up -e .env start

down:
	$(COMPOSE) down

reset:
	$(COMPOSE) down -v

# .env from .env.example on first run; fills JWT keys when JWT_PRIVATE_KEY is empty.
env:
	@test -f .env || cp .env.example .env
	@grep -q '^JWT_PRIVATE_KEY="-' .env || { sed -i '/^JWT_P[A-Z]*_KEY=/d' .env; $(MAKE) -s keys >> .env; echo "generated JWT keys into .env"; }

migrate:
	cd api && npm run db:migrate

seed:
	cd api && npm run db:seed

# honcho (Procfile runner) via uvx so no global install is needed.
dev:
	uvx honcho -f Procfile.dev -e .env start

test:
	cd api && npx vitest run
	cd workers && uv run pytest

types:
	node contracts/gen.mjs
	cd api && npm run openapi

golden:
	cd workers && uv run pytest tests/golden -m golden

keys:
	@node -e 'const {generateKeyPairSync}=require("crypto");const k=generateKeyPairSync("ed25519");const e=s=>s.replace(/\n/g,"\\n");console.log("JWT_PRIVATE_KEY=\""+e(k.privateKey.export({type:"pkcs8",format:"pem"}))+"\"");console.log("JWT_PUBLIC_KEY=\""+e(k.publicKey.export({type:"spki",format:"pem"}))+"\"")'
