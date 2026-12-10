#!/usr/bin/env bash
# Demo stack (docs/04 task 5.8): datastores, migrations, both servers, a seeded room.
#
#   npm run demo                 # Postgres via docker compose, provider from .env
#   PROVIDER=fake npm run demo   # no provider key needed; translations are marked
#
# Stop and wipe everything with `npm run reset`.
set -euo pipefail
cd "$(dirname "$0")/.."

API_PORT="${API_PORT:-3001}"
WEB_PORT="${WEB_PORT:-5173}"

fail() { echo "demo: $1" >&2; exit 1; }

command -v docker >/dev/null 2>&1 || fail "docker is required (Docker Desktop). See docs/09-DEVOPS.md."
docker compose version >/dev/null 2>&1 || fail "docker compose v2 is required."
command -v bun >/dev/null 2>&1 || fail "bun is required to run the seed script."
command -v curl >/dev/null 2>&1 || fail "curl is required to wait for readiness."

echo "==> datastores"
docker compose up -d postgres redis

echo "==> waiting for postgres"
for attempt in $(seq 1 30); do
  if docker compose exec -T postgres pg_isready -U babel -d babelbridge >/dev/null 2>&1; then
    break
  fi
  [ "$attempt" -eq 30 ] && fail "postgres did not become ready in 30s"
  sleep 1
done

echo "==> migrations"
bun x prisma migrate deploy --schema apps/server/prisma/schema.prisma

mkdir -p .demo

echo "==> API on :$API_PORT"
STORE=postgres PORT="$API_PORT" npm --prefix apps/server run dev > .demo/server.log 2>&1 &
echo $! > .demo/server.pid

echo "==> web on :$WEB_PORT"
npm --prefix apps/web run dev > .demo/web.log 2>&1 &
echo $! > .demo/web.pid

echo "==> waiting for both servers"
for attempt in $(seq 1 60); do
  if curl -fsS "http://127.0.0.1:$API_PORT/healthz" >/dev/null 2>&1 &&
    curl -fsS "http://127.0.0.1:$WEB_PORT/" >/dev/null 2>&1; then
    break
  fi
  if [ "$attempt" -eq 60 ]; then
    fail "servers did not start; see .demo/server.log and .demo/web.log"
  fi
  sleep 1
done

echo "==> seeding"
API_URL="http://127.0.0.1:$API_PORT" bun apps/server/scripts/seed-demo.ts

echo "Demo is up:"
echo "  web  http://127.0.0.1:$WEB_PORT"
echo "  api  http://127.0.0.1:$API_PORT/healthz"
echo "  logs .demo/server.log and .demo/web.log"
echo "  stop + wipe: npm run reset"
