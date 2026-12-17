# 09 — DevOps & Configuration

**Status:** Valid for P0–P5 · Local-first, one deployable, no Kubernetes.

The rule for this project: **anything that takes more than 10 minutes to set up will not be set up
during the hackathon.** Optimize for `docker compose up` and one command to run both apps.

---

## 1. Environments

| Environment | Purpose | Data | Providers |
|-------------|---------|------|-----------|
| `local` | Development, tests | Seeded, disposable | `fake` by default; real when `PROVIDER=deepl` (the only real translator) |
| `preview` | Judge/demo URL | Seeded demo room | Real (budget-capped) |
| `production` | Post-event | Real | Real (budget-capped, paid tier) |

There is no staging tier. The preview environment *is* the demo; treat a change to it as a release.

Environment identity comes from `APP_ENV`, and it changes behaviour in exactly three places:

1. CORS allowlist (`APP_ORIGIN` only, plus localhost in `local`).
2. Error verbosity (`details` in `local`, stripped otherwise).
3. `/healthz` extras (`limits`, provider usage, commit hash).

Everything else must behave identically. If a feature only works in `local`, it is broken.

---

## 2. Environment variables

`.env.example` is the canonical list. The server validates every variable at boot with Zod and
**exits non-zero** on failure — a misconfigured server must not start and serve errors.

| Variable | Required | Default | Notes |
|----------|----------|---------|-------|
| `APP_ENV` | yes | `local` | `local\|preview\|production` |
| `APP_ORIGIN` | yes | `http://localhost:5173` | Exact origin, no trailing slash. Used for CORS + CSP |
| `HOST` | no | `127.0.0.1` | Bind address. `0.0.0.0` inside a container, never on a laptop |
| `PORT` | no | `3001` | Server HTTP port |
| `TRUST_PROXY` | no | `0` | Trusted reverse-proxy hops for per-IP limits. `0` ignores `X-Forwarded-For` (direct connection); set `1` behind one proxy (Render, nginx). Never more hops than you run |
| `WEB_DIST` | no | — | Folder with the built SPA (`apps/web/dist`). When set, the server serves it on the same origin as the API and WebSocket. Unset = API only |
| `DATABASE_URL` | yes | — | `postgresql://user:pass@host:5432/babelbridge` |
| `REDIS_URL` | yes | — | `redis://:pass@host:6379/0` (password required) |
| `STORE` | no | `postgres` | `postgres\|memory`. `memory` = in-process, local only, refused in production |
| `JWT_SECRET` | yes | — | ≥ 32 bytes, random. Boot rejects `changeme`/`secret` |
| `PROVIDER` | no | `fake` | `deepl\|fake` (DeepL is the only real translator, ADR-020) |
| `DEEPL_API_KEY` | if `PROVIDER=deepl` | — | Free keys end `:fx` ⇒ `api-free.deepl.com` |
| `DEEPL_API_URL` | no | derived | Override for testing or a proxy |
| `PROVIDER_TIMEOUT_MS` | no | `2500` | One provider call's deadline; then degrade + background retry |
| `PROVIDER_BREAKER_FAILURES` | no | `5` | Consecutive failures that open the breaker |
| `PROVIDER_BREAKER_OPEN_MS` | no | `30000` | Open window before one half-open probe |
| `MAX_FANOUT_LANGS` | no | `5` | Cost control; see [05](./05-SECURITY.md) |
| `BUDGET_GUEST_MONTHLY_CHARS` | no | `20000` | Per guest user |
| `BUDGET_USER_MONTHLY_CHARS` | no | `50000` | Per registered user |
| `BUDGET_GLOBAL_DAILY_CHARS` | no | `500000` | Hard stop for the whole deployment |
| `MAX_MESSAGE_LENGTH` | no | `2000` | Mirrored in `packages/shared` |
| `MESSAGE_RETENTION_DAYS` | no | `30` | Age at which messages, and then their room, are pruned |
| `ENABLE_RETENTION_JOB` | no | `false` | Runs at boot then every 24 h; true on exactly one instance |
| `LOG_LEVEL` | no | `info` | `debug\|info\|warn\|error` |

Rules:

- The browser calls the API with relative URLs on the same origin, so there is no public API-URL build variable and no `VITE_*` variable. Do not add one for a secret.
- Never read `process.env` outside `config.ts`. One validated object, imported everywhere.
- Secrets are set in the hosting dashboard or `.env`, never committed. `.env` is gitignored;
  `.env.example` holds placeholders only.
- `STORE=memory` exists for a machine without Docker: rooms, members, messages, `seq` and idempotency
  keys live in the server process, so **a restart loses everything**. It is refused when
  `APP_ENV=production`, and `/healthz` reports `store: "memory"` so it cannot be mistaken for
  durable. Postgres remains the only durable path ([07](./07-DATA-MODEL.md)); the adapter sits behind
  the same `Store` port, so nothing in the services knows the difference.

---

## 3. Local stack

### 3.1 `docker-compose.yml` (shape)

```yaml
services:
  postgres:
    image: postgres:16-alpine
    environment:
      POSTGRES_USER: babel
      POSTGRES_PASSWORD: babel_local_only
      POSTGRES_DB: babelbridge
    ports: ["127.0.0.1:5432:5432"]
    volumes: ["pgdata:/var/lib/postgresql/data"]
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U babel -d babelbridge"]
      interval: 5s
      retries: 10

  redis:
    image: redis:7-alpine
    command: ["redis-server", "--requirepass", "babel_local_only", "--appendonly", "no"]
    ports: ["127.0.0.1:6379:6379"]
    healthcheck:
      test: ["CMD", "redis-cli", "-a", "babel_local_only", "ping"]
      interval: 5s
      retries: 10

volumes:
  pgdata:
```

- Ports bind to loopback so a laptop on a café network is not a public database (C-21). The
  app refuses the local passwords when `APP_ENV=production`, and refuses a password-less
  `REDIS_URL` there too.
- Local passwords are intentionally obvious. They are not secrets; they are a signal that this file
  is not for production.
- `appendonly no` is deliberate: Redis holds caches and counters, and a fast restart is more valuable
  locally than durability. Production uses a managed instance with its own persistence policy.

### 3.2 Commands

| Command | Does |
|---------|------|
| `docker compose up -d` | Postgres + Redis |
| `bun install` | Install workspace deps |
| `npm run db:migrate` | `prisma migrate dev` (needs Postgres) |
| `npm run dev` | Web `:5173` + server `:3001` (concurrently) |
| `npm run dev:server` | Server only, `tsx watch` |
| `npm run dev:web` | Web only, Vite HMR |
| `npm run typecheck` | `tsc --noEmit` across workspaces |
| `npm run lint` | Lexical rule check (`apps/server/scripts/lint.ts`): no `any`, no suppressions, no `console.log`, no eval/HTML injection, no wildcard CORS, no skipped tests |
| `npm run test:unit` | Vitest: every server suite, including socket behaviour, on memory adapters |
| `npm run test:e2e` | Playwright golden path; starts both dev servers itself |
| `npm --prefix apps/server run load:smoke` | 50 sockets × 10 msg/s, prints p50/p95/p99 and RSS |
| `npm run demo` | Datastores, migrations, both servers, seeded en/ja/pt-BR room (needs Docker) |
| `npm run reset` | Stop the demo servers, `docker compose down -v` |
| `npm run build` | Web bundle + server compile |

There is no `db:seed` script of its own: the demo room is created by
`apps/server/scripts/seed-demo.ts`, which `npm run demo` calls once both servers are healthy.
`npm run reset` stops the two processes recorded in `.demo/` and drops the compose volume on this
machine — it never reads `DATABASE_URL`, so it cannot reach a shared database. That is why it needs
no `APP_ENV` guard: the blast radius is one local volume.

`npm run lint` needs no dependency on purpose (`apps/server/scripts/lint.ts`): it scans
`apps/server/src`, `apps/web/src`, `packages/shared/src` and `apps/server/test` for the binding
rules — `any`, `@ts-ignore`/`eslint-disable`, `console.log`, `eval`/`dangerouslySetInnerHTML`/
`child_process`, `origin: '*'`, skipped tests. Comments are masked first, so prose is never a
finding. It is not a type-aware linter; if a rule ever needs types, propose ESLint with an ADR.

`npm run test:service` has no home yet, and `AGENTS.md` now says so outright. There is no
infra-backed suite — every test builds the memory store and ephemeral ports directly, and while
`prisma-store.ts` and `redis-ports.ts` exist, no test drives them — so today a `test:service` would
be an alias at best and a false claim at worst. What exists instead is `verify:durable` (§3.2b), a
manual check against a live Postgres + Redis; `npm run test:unit` remains the whole automated
server suite.

If boot fails with `PORT: Number must be greater than or equal to 1`, something in the **environment**
is supplying `PORT=0`. `process.loadEnvFile` never overrides an existing variable, so an inherited
`PORT` wins over `.env` and editing the file changes nothing. Check with `echo "$PORT"` (or
`[Environment]::GetEnvironmentVariable('PORT','Process')`) and start with `env -u PORT npm run dev`.
`.env.example` ships `PORT=3001`; `0` means "any free port" to Node, which this server refuses on
purpose because the Vite proxy targets 3001.

> **`npm run typecheck` while `npm run dev` is running.** `typecheck` runs `npm run setup`, which runs
> `prisma generate`. That rewrites `query_engine-windows.dll.node`, and the running server holds it,
> so generate fails with `EPERM: operation not permitted, rename ...` on Windows. Stop the dev stack
> (`netstat -ano | grep :3001`, then `taskkill /F /T /PID <pid>`), run the check, then start it again.
> The same applies to `npm run db:generate` after a schema change.

> **Install vs run.** Dependencies install with `bun install` (fast, lockfile committed); scripts run
> with `npm run …`. Reason: Bun 1.4's script shell fails to spawn the `.exe` shims it generates when
> Windows Device Guard blocks them, while npm resolves each tool through `bun x`. Package scripts
> therefore call `bun x <tool>` instead of a bare binary name, which also works on macOS and Linux.
> `npm run setup` builds the shared package and generates the Prisma client — `dev`, `build` and
> `typecheck` all run it first.

### 3.2a No Docker: local binaries (what this machine used)

The durable path was verified on 2026-12-12 without Docker, using the official Windows PostgreSQL
binaries and a Windows Redis build, both unpacked under `%TEMP%` and bound to 127.0.0.1 on
non-default ports:

```bash
# PostgreSQL 16.4 binaries (unpacks to pgsql/bin)
initdb -D data -U babel --pwfile pw.txt -E UTF8 --locale=C -A scram-sha-256
pg_ctl -D data -l pg.log -o "-p 55432 -c listen_addresses=127.0.0.1" start
createdb -h 127.0.0.1 -p 55432 -U babel babelbridge

# Redis 5.0.14.1 for Windows
redis-server --port 56379 --bind 127.0.0.1 --appendonly no --save ""

# then, with DATABASE_URL and REDIS_URL exported:
npm --prefix apps/server exec prisma migrate deploy   # all migrations
STORE=postgres PROVIDER=fake APP_ENV=local PORT=3002 npm --prefix apps/server run dev
BASE_URL=http://127.0.0.1:3002 npm --prefix apps/server run verify:durable
```

Redis 5 is enough for what the server uses today (`INCR`, `SET … EX`, `GET`, `DEL`); the production
target is 7. Start `pg_ctl` in the background: killing the shell that owns it takes the server
down with it, and Windows reports the crash as exception `0xC0000142`.

### 3.2b `verify:durable` (the only check that touches the real adapters)

`apps/server/scripts/verify-durable.ts` drives a running server through the public HTTP and socket
API: guest auth, room create and join, send, translation, edit with re-translation, delete with the
`seq` gap kept, sign-up, recovery and sign-in. It prints JSON and exits non-zero on the first
failed expectation. `RESUME_CODE=<code>` turns it into the restart check — it rejoins the room,
asserts the history survived, and asserts the next message continues `seq` instead of restarting.

### 3.3 Two-node test (proves the Redis adapter)

```bash
docker compose up -d --scale server=2   # requires the server service in compose
# or, from two terminals:
PORT=3001 node dist/index.js & PORT=3002 node dist/index.js &
```

Then put both behind a round-robin proxy (Caddy/nginx) and run the golden path. **Without this test
the multiprocess story is a claim, not a fact** (NFR-04).

---

### 3.4 Dependency audit and pin review (task 4.8)

Run `bun audit` at the end of each phase and record the result. The audit is a review step, not an
upgrade step: **no version changes without an ADR and approval** (AGENTS.md rule 1). The 2026-12-09
run and its decision are [ADR-017](./11-RISK-AND-DECISIONS.md#adr-017--dependency-audit-result-record-do-not-bump-p4-task-48).

```bash
bun audit                 # whole workspace; exits non-zero when advisories exist
bun audit --production    # what a runtime image actually carries
```

Read the output by reachability, not by count. A `critical` in `vitest`'s worker pool cannot hurt a
deployed server; a `high` in `ws` or `zod` can. Pins: runtime versions are caret ranges, but
`bun.lock` is committed and the Dockerfile installs with `--frozen-lockfile`, so the shipped set is
exact — review the lockfile diff, not just `package.json`.

### Demo stack

`npm run demo` runs the whole demo locally: `docker compose up -d` for Postgres and Redis,
`prisma migrate deploy`, both dev servers (logs and PIDs in `.demo/`), then a seed room with three
people — Mira (en), Kenji (ja), Ana (pt-BR) — each writing in their own language.

- The translation provider comes from `.env`. Without a DeepL key, run `PROVIDER=fake npm run demo`;
the fake provider marks output, which is enough to demonstrate the flow.
- Requires Docker Desktop (compose v2), `bun` and `curl`; the script names the missing one and exits.
- `npm run reset` stops the two servers and runs `docker compose down -v`. The local database and
Redis volume are deleted; that is the point.
- The seed uses only the public API and the `message:send` socket contract, so what it creates is
what a user creates — no direct database writes to drift from the app.

`npm run test:e2e` (ADR-016) needs `bun x playwright install chromium` once per machine. It starts
both servers itself with `STORE=memory` and `PROVIDER=fake`, so the golden path needs no Docker.

## 4. Build and deploy

### 4.1 Build outputs

| Artifact | Details |
|----------|---------|
| `apps/web/dist` | Static SPA. Can be served by any CDN or by the Node process |
| `apps/server/dist` | Compiled JS, `node dist/index.js` |
| `prisma/migrations` | Applied with `prisma migrate deploy` at release, not at boot of every instance |

The supported deployment serves the SPA from the Node process: set `WEB_DIST` to the built
`apps/web/dist` folder (the Dockerfile sets `/app/web`). One origin then covers REST, Socket.IO
and the static bundle, so CORS and CSP stay tight and the client's relative URLs work without a
build-time API URL. If a CDN is used instead, it must reverse-proxy `/api`, `/socket.io`,
`/healthz` and `/readyz` to the server, and `APP_ORIGIN` stays the single public origin.

### 4.2 Deploy sequence

```
1. build image: docker build -f infra/Dockerfile -t babelbridge:$TAG .
2. run migrations (one-off, same image before new instances take traffic):
   docker run --rm -e DATABASE_URL=... babelbridge:$TAG \
     node node_modules/prisma/build/index.js migrate deploy --schema prisma/schema.prisma
3. roll out new instances with APP_ENV=production, APP_ORIGIN=https://<host>,
   DATABASE_URL, REDIS_URL, JWT_SECRET, PROVIDER=deepl, DEEPL_API_KEY,
   TRUST_PROXY=1 (behind one proxy), STORE=postgres, ENABLE_RETENTION_JOB=true on one instance
4. health check /readyz, then shift traffic
5. watch error rate + provider latency for 5 min
6. if bad: roll back to the previous image (migrations are forward-only — see below)
```

### 4.3 Dockerfile

`infra/Dockerfile` is the deployable. Build stage uses `oven/bun:1` to install from `bun.lock` and build shared, server and web. Runtime stage is `node:20-bookworm-slim`, runs as the non-root `node` user, and copies the root `node_modules`, `apps/server/node_modules`, `apps/server/dist`, `apps/server/prisma`, `apps/web/dist` (as `/app/web`) and `packages/shared`. It keeps that layout because Bun 1.4's isolated install puts workspace packages in each workspace's `node_modules` and links them into `/app/node_modules/.bun`; the container runs `node dist/index.js` with working directory `/app/apps/server` so Node resolves them. No `.env` is copied in; env comes from the platform. The image includes the installed workspace dependency tree (dev dependencies are not pruned yet). `HOST=0.0.0.0`, `PORT=3001` and `WEB_DIST=/app/web` are the image defaults. The healthcheck fetches `/readyz`, which fails if DB or Redis are unreachable, so the orchestrator does not send traffic to a node that cannot serve. Migrations run from `/app/apps/server`: `node node_modules/prisma/build/index.js migrate deploy --schema prisma/schema.prisma`. The build was not run on the development machine (no Docker there); verify the first image build on the deploy host and record the tag for rollback. Behind a reverse proxy set `TRUST_PROXY` to the number of proxy hops (normally `1`) so per-IP limits see real client addresses instead of the proxy's.

### 4.4 Rollback

| Change type | Rollback |
|-------------|----------|
| Code only | Redeploy the previous image |
| Additive migration | Code rollback is safe (old code ignores new nullable columns) |
| Destructive migration | **No automatic rollback.** Restore from backup, or ship a forward fix. Decide this before deploying, and write it in the PR |

Rule: never ship a destructive migration on demo day.

### 4.5 Permanent free deploy on Render + Neon + Upstash

`render.yaml` at the repo root is a Blueprint for one Render web service built from
`infra/Dockerfile`. Postgres is Neon and Redis is Upstash, both external so neither expires
with Render's free database. No new dependency is needed.

| Account | Why | Free catch |
|---------|-----|------------|
| GitHub | Holds the private repo Render builds from | — |
| Render | Runs the Docker web service (API, Socket.IO, SPA on one origin) | Free plan sleeps after 15 min idle and wakes in about 1 min; 750 instance hours/month; no payment method required |
| Neon | Managed Postgres | Free plan; pick the region nearest the Render region (Blueprint uses `singapore`) |
| Upstash | Managed Redis (TLS only) | Free plan; TCP is supported with the standard `redis` client |
| DeepL | Translation provider | Reuse the existing account; free `:fx` keys use `api-free.deepl.com` |

Values to paste into the Render Blueprint form (marked `sync: false` in `render.yaml`):

| Variable | Where to get it | Shape |
|----------|-----------------|-------|
| `DATABASE_URL` | Neon Console → project → **Connect**; turn **Connection pooling** off (Prisma Migrate needs the direct endpoint) | `postgresql://user:pass@ep-...neon.tech/neondb?sslmode=require` |
| `REDIS_URL` | Upstash Console → database → **Connect** → **TCP** | `rediss://default:<token>@<endpoint>:6379` |
| `DEEPL_API_KEY` | DeepL account → API keys (already in the local `.env`) | free keys end `:fx` |

Steps:

1. Push this repo to GitHub (private is fine) and sign in to Render with GitHub.
2. Render Dashboard → **New** → **Blueprint** → pick the repo. Render reads `render.yaml`.
3. When prompted, paste `DATABASE_URL`, `REDIS_URL` and `DEEPL_API_KEY`. `JWT_SECRET` is generated
   by Render. Apply the Blueprint and wait for the first build and deploy.
4. If the service name `babelbridge-chat` is taken, change `name` and `APP_ORIGIN` together in
   `render.yaml` to the assigned `https://<name>.onrender.com` origin and redeploy.
5. Open `https://<name>.onrender.com/readyz`; it must return 200 with `db: ok`, `redis: ok` and
   `providers.deepl.ok: true`. Then run the two-browser check from §8.

Notes specific to the free plan:

- Render's `preDeployCommand` is paid-only. The Blueprint's `dockerCommand` runs
  `prisma migrate deploy` before `node dist/index.js`. That is safe on one free instance. On a paid
  plan, move the migration command to `preDeployCommand` and leave `dockerCommand` unset.
- The free instance sleeps after 15 idle minutes. The first request after a sleep waits about a
  minute; open the room early before a demo.
- `.dockerignore` keeps `.env` out of the image. Secrets live only in the Render dashboard.
- The Neon pooled URL is not used because the same `DATABASE_URL` serves both migrations and the
  app; at demo scale the direct endpoint is enough.

---

## 5. Observability

### 5.1 Signals we actually use

| Signal | Where | Alert threshold |
|--------|-------|-----------------|
| HTTP 5xx rate | logs/metrics | > 2 % over 5 min |
| Socket disconnect rate | metrics | > 20 % of connections in 1 min (a deploy or a bug) |
| `translation_ms` p95 | logs | > 1 500 ms for 5 min |
| Provider error ratio | metrics | > 10 % for 2 min (sustained ⇒ breaker open or retries failing) |
| `billedChars` per minute | budget keys | 10× the session median |
| Event-loop lag p95 | `perf_hooks` | > 100 ms |
| `messages_failed_delivery` | counter | > 0 |

For a hackathon there is no pager. The point is that when the demo misbehaves you can answer "is it
us, the provider, or the network?" in under a minute.

### 5.2 Log shape (one line, JSON)

```json
{"level":"info","time":"2026-11-30T17:31:02.114Z","msg":"message.persisted","requestId":"01J8Z9","socketId":"abc","userId":"6f1c","roomId":"2a7d","messageId":"9b3e","seq":128,"textLength":31,"textHash":"8f14e4","durMs":4}
```

Mandatory fields on anything on the message path: `messageId`, `roomId`, `seq`, `textLength`,
`durMs`. Never `text`.

### 5.3 Metrics endpoint (Phase 5, optional but cheap)

Prometheus text on `/metrics`, protected by a bearer token or private network:

```
babelbridge_messages_total{result="ok|failed"}
babelbridge_translation_seconds{provider="deepl",cache="hit|miss"} (histogram)
babelbridge_chars_billed_total{provider="deepl"}
babelbridge_sockets_connected
babelbridge_provider_errors_total{provider,code}
babelbridge_budget_used_ratio{scope="user|global"} (gauge)
```

---

## 6. Runbook

### 6.1 "The app is down"

1. `curl -s $HOST/readyz` — is it the process, the DB, or Redis?
2. Process alive but not ready ⇒ dependency. Check provider/DB/Redis status pages.
3. Process dead ⇒ read the last 50 log lines for a boot-time config error (usually a missing env var
   after a deploy).
4. If Redis is down: sends will fail honestly. Restart Redis; `ensureSeq()` reseeds counters on the
   next send. No data is lost (messages are in Postgres).

### 6.2 "Translations stopped"

1. `/healthz` → `providers` block. Breaker open? Credentials missing? Usage at limit?
2. `GET /v2/usage` equivalent via the health check — free-tier cap is the most common cause.
3. Rotate the key, redeploy, watch the breaker close within 30 s.
4. If both providers are down, the app is still usable in degraded mode. Communicate that; do not
   hide it.

### 6.3 "The demo room is a mess"

```bash
npm run reset      # local only: drop, migrate, seed
```

For a deployed environment, there is no reset command by design. Create a new room with a new code
and use it for the demo.

### 6.4 "We are being spammed / the budget is draining"

1. Lower `BUDGET_GLOBAL_DAILY_CHARS` to the current usage and redeploy (immediate hard stop).
2. Identify the `userId`/`roomId` from `usage:` keys and logs.
3. Rotate the join code of the abused room.
4. Tighten `MAX_FANOUT_LANGS` and the send rate limit if the attack continues.

---

## 7. Cost model (demo scale)

| Item | Assumption | Monthly |
|------|-----------|---------|
| Node instance | 1 × small (512 MB–1 GB) | $0–7 |
| Postgres | managed smallest, or same box | $0–15 |
| Redis | managed smallest, or same box | $0–10 |
| DeepL | Developer: 1 M chars one-time, free; Growth (~€22/M + monthly fee) after | $0 |
| Egress | tiny (text only) | ~$0 |
| **Total** | | **$0–32** |

Cost drivers, in order: translation characters (cache and fan-out control them), instance count,
managed-database minimums. Bandwidth is irrelevant at this scale — which is exactly why the budget
guard matters more than any other cost control.

### 7.1 Building this at $0 (verified November 2026)

Every line below is a genuinely free tier that needs **no payment method**.

| Need | Free option | Catch |
|------|-------------|-------|
| Postgres | local Docker (dev); **Neon** free (1 GB, permanent plan) | Neon free is not a trial; Render's free Postgres is time-limited, so do not store the demo there |
| Redis | local Docker (dev); **Upstash** free (250 MB, 10 GB/month) | Command-metered past the allowance; fine for a demo |
| Node + WebSocket host | **Render** free web service | Sleeps after 15 min idle, ~1 min cold start — open the demo tab early or ping it |
| Static SPA | Render static site, Cloudflare Pages | — |
| Translation | **DeepL Developer**: 1 M chars, one-time, no card | Never resets; budget it like a tank, not a tap |
| Translation, zero accounts | **`PROVIDER=fake`** (already shipped) | No signup, no key, no network; it marks the output as fake, so it proves the flow but not the quality. DeepL is the only real translator (ADR-020) |

**What is not free, or costs money the moment you cross a line**

- **No other translation provider.** Google Cloud Translation and the self-hosted adapter were
  removed on 2026-12-16 (ADR-020): stay on DeepL, with `PROVIDER=fake` for tests and offline demos.
- **Serverless hosts** (Vercel functions, Cloudflare Workers) are not a drop-in home for this server:
  Socket.IO needs a long-lived Node process. Render/Fly-style containers, or a local tunnel for the
  demo, are the realistic free paths.
- Any always-on VPS, a custom domain, and paid Redis/Postgres tiers.
- **Exceeding the DeepL allowance.** Characters are billed per target language: a 100-character
  message fanned out to three languages consumes 300. The cache and `MAX_FANOUT_LANGS` keep this
  bounded — this is why they exist.

---

## 8. Pre-demo deployment checklist

```
[ ] APP_ENV=preview, APP_ORIGIN matches the exact public origin (scheme + host, no trailing slash)
[ ] WEB_DIST points at the built SPA (the Dockerfile sets /app/web) so one origin serves the app, REST and WebSocket
[ ] TRUST_PROXY matches the real proxy hop count (normally 1 behind Render/nginx; 0 with no proxy), so per-IP limits key on the client address
[ ] JWT_SECRET is random, ≥32 bytes, not the example value
[ ] DATABASE_URL and REDIS_URL point at the deployed services, TLS/auth enabled
[ ] Migrations applied (prisma migrate deploy) and the version logged at boot
[ ] PROVIDER=deepl with a real key; /healthz shows usage and limit
[ ] Budgets set to demo-appropriate values (global daily cap especially)
[ ] CORS: a request from a foreign Origin is rejected (curl test)
[ ] CSP/HSTS headers present on the deployed origin
[ ] `/readyz` 200 through the public URL, `/healthz` reports each dependency
[ ] Web bundle contains no secrets (grep for DEEPL/key prefixes)
[ ] Two browsers, two languages, real provider: message arrives translated
[ ] Provider kill-test: revoke key → degraded state, no crash, then restore
[ ] Logs are visible and contain no message text
[ ] Rollback image tag recorded
[ ] Demo room created, code written on a sticky note, seed users ready
```
