SHELL := /bin/bash
COMPOSE := docker compose -f infra/docker-compose.yml
# Web app the local stack runs; override with `make up WEB_DIR=../komputy_web` for the old UI.
WEB_DIR ?= ../Komputy_Web_Final
WEB_NAME := $(notdir $(abspath $(WEB_DIR)))
.PHONY: install infra infra-down up down reset env migrate seed dev test types golden keys

install:
	cd api && npm ci
	cd workers && uv sync

infra:
	$(COMPOSE) up -d

infra-down:
	@pkill -f "$(WEB_NAME)/node_modules/.bin/next dev" 2>/dev/null; true
	$(COMPOSE) down

# Whole local stack: infra (healthy), .env + JWT keys, migrations, then API, workers and the web app ($(WEB_DIR)).
up: env
	# minio-init is a one-shot (exits 0); Compose v5 --wait treats any exited container as a failure, so wait on the services only.
	$(COMPOSE) up -d --wait postgres redis minio mailpit
	$(COMPOSE) run --rm minio-init
	$(MAKE) migrate
	# a leftover web dev server (Ctrl+C that did not reach it) makes Next refuse to start a second one
	@pkill -f "$(WEB_NAME)/node_modules/.bin/next dev" 2>/dev/null; true
	{ cat Procfile.dev; echo 'web: cd $(abspath $(WEB_DIR)) && PORT=3000 API_URL=http://localhost:4100 npm run dev'; } > .Procfile.up
	uvx honcho -f .Procfile.up -e .env start

down:
	@pkill -f "$(WEB_NAME)/node_modules/.bin/next dev" 2>/dev/null; true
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
	uvx honcho -e .env run bash -c 'cd api && npm run db:seed'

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
