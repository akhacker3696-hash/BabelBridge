#!/usr/bin/env bash
# Fresh start (docs/04 task 5.8): stop the demo servers, drop the datastore volumes.
#
# This deletes the local Postgres volume. It is a development reset, nothing else.
set -euo pipefail
cd "$(dirname "$0")/.."

stop_pid() {
  local file="$1"
  [ -f "$file" ] || return 0
  local pid
  pid="$(cat "$file")"
  if command -v taskkill >/dev/null 2>&1; then
    taskkill //F //PID "$pid" >/dev/null 2>&1 || true
  else
    kill "$pid" >/dev/null 2>&1 || true
  fi
  rm -f "$file"
}

echo "==> stopping demo servers"
stop_pid .demo/server.pid
stop_pid .demo/web.pid
rm -rf .demo

if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
  echo "==> dropping datastore volumes (fresh database)"
  docker compose down -v
else
  echo "docker is not available; skipped the volume reset."
fi

echo "Reset. Run 'npm run demo' for a clean stack."
