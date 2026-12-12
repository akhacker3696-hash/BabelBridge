# BabelBridge — Real-Time Translated Chat

> Type in your language. Everyone reads in theirs.

BabelBridge is a real-time chat application where every message is machine-translated on the
server before it reaches the reader. Participants never switch languages manually, never copy
text into a translator, and never wait for a round trip they can see.

The documents below are the contract the implementation follows, in this order. Phases 0–5 have
shipped, plus P6 items 6.3 (passphrase accounts) and 6.7 (read receipts): the server, the web app,
the unit and socket suites, the load smoke test, the Playwright golden path and the demo scripts all
exist and run. [The status board](#6-status-board) says what
is done and what is deliberately still open.

---

## 1. Document map

Read in this order. Later documents assume the earlier ones.

| # | Document | Answers | Audience |
|---|----------|---------|----------|
| 00 | [README](./README.md) (this file) | What are we building, how do the docs fit together? | Everyone |
| 01 | [Requirements](./docs/01-REQUIREMENTS.md) | What must the product do, for whom, and how do we know it works? | Everyone |
| 02 | [Rules](./docs/02-RULES.md) | How do we write code here? What is forbidden? | Implementers, AI agents |
| 03 | [Architecture](./docs/03-ARCHITECTURE.md) | How is it built, why these parts, how does a message flow? | Implementers, reviewers |
| 04 | [Phases](./docs/04-PHASES.md) | What do we build first, and when is a phase done? | Everyone |
| 05 | [Security](./docs/05-SECURITY.md) | What can go wrong, and which control stops it? | Implementers, reviewers |
| 06 | [API Contract](./docs/06-API-CONTRACT.md) | Exact REST routes, Socket.IO events, payloads, error codes | Frontend + backend |
| 07 | [Data Model](./docs/07-DATA-MODEL.md) | Tables, Redis keys, TTLs, indexes, retention | Backend |
| 08 | [Testing & QA](./docs/08-TESTING.md) | What is tested, how, and the demo checklist | Everyone |
| 09 | [DevOps & Config](./docs/09-DEVOPS.md) | Environments, env vars, local stack, deploy, observability | Implementers |
| 10 | [AI Workflow](./docs/10-AI-WORKFLOW.md) | How to run this project with an AI agent without losing control | Everyone |
| 11 | [Risks & Decisions](./docs/11-RISK-AND-DECISIONS.md) | ADRs and the risk register | Everyone |
| 12 | [UX Spec](./docs/12-UX-SPEC.md) | Screens, states, copy, accessibility | Frontend |
| — | [AGENTS.md](./AGENTS.md) | Machine-facing rule file for coding agents | AI agents |
| — | [.env.example](./.env.example) | Every environment variable, with safe defaults | Implementers |

**Precedence when documents disagree:** `AGENTS.md` > `02-RULES.md` > `05-SECURITY.md` >
`06-API-CONTRACT.md` > `03-ARCHITECTURE.md` > `01-REQUIREMENTS.md` > everything else.
If two documents conflict, fix the documents in the same pull request — do not "decide in code".

---

## 2. Product in one page

**Problem.** A five-person team spans four languages. Today every message costs a copy, a paste,
a translate, and a paste back. Half the nuance is lost and nobody replies to the person who spoke
first.

**Solution.** A room-based chat where the sender types naturally. The server detects the source
language, translates once per distinct *reader* language, caches the result, and pushes it to each
participant already in their own language. The original stays available on demand, because trust
requires being able to check the machine.

**Non-goals.** This is not a translator product, not a voice/video product, not a social network,
and not a document translation tool. See [Requirements §7](./docs/01-REQUIREMENTS.md).

**Definition of a winning demo.** Two browsers, two languages, one room: a message typed in
Japanese appears in Portuguese in well under a second, the message's **Original** toggle reveals
exactly what was typed, and disconnecting one browser does not lose a single message.

---

## 3. Stack (locked by [ADR-001](./docs/11-RISK-AND-DECISIONS.md))

| Layer | Choice | Why |
|-------|--------|-----|
| Frontend | React 18 + Vite + TypeScript + Tailwind | Fast HMR, tiny config, no SSR needed for an authed app |
| Realtime client | `socket.io-client` 4.x, **websocket transport only** | No sticky sessions required when scaling |
| Backend | Node.js 20 + Express 4 + Socket.IO 4.8 + TypeScript | One process serves REST + websocket |
| Fan-out | `@socket.io/redis-adapter` 7.x + `redis` 4.x (pub/sub pair) | Broadcast across N nodes without app changes |
| Durable store | PostgreSQL 16 + Prisma 5 | Messages must survive a deploy mid-conversation |
| Ephemeral store | Redis 7 | Presence, translation cache, rate limits, budgets |
| Translation | DeepL API Developer plan (primary) → Google Cloud Translation v3 (fallback) | DeepL quality; the Developer plan is free and needs no card; two providers removes a single point of failure |
| Validation | Zod at every trust boundary | One schema shared by client and server |
| Tests | Vitest (server unit + socket suites), Playwright (`npm run test:e2e`) | Fast loop on memory adapters, one honest end-to-end test |

> DeepL `:fx` keys (free Developer plan) are served from `api-free.deepl.com`; paid keys from
> `api.deepl.com`. The adapter picks the host from the key suffix — see
> [Architecture §5.2](./docs/03-ARCHITECTURE.md).
>
> **Free-tier reality (verified Nov 2026):** DeepL's free allowance is **1 000 000 characters,
> one-time, and never resets** — the old 500 000/month plan is no longer sold. Google's 500 000/month
> free tier needs a billing account with a card on file. A fully card-free build is possible; see
> [DevOps §7.1](./docs/09-DEVOPS.md).

---

## 4. Repository layout (what ships)

```
babelbridge/
├─ AGENTS.md                 # rules for coding agents
├─ README.md
├─ .env.example
├─ docker-compose.yml        # postgres + redis for local dev
├─ playwright.config.ts      # golden path; boots both dev servers itself (ADR-016)
├─ e2e/
│  └─ golden-path.spec.ts    # two contexts, two languages, original toggle, rejoin
├─ scripts/
│  ├─ demo.sh                # datastores → migrate → servers → seeded room
│  └─ reset.sh               # stop the demo servers, drop the volume
├─ docs/                     # 00–12 (this set)
├─ packages/
│  └─ shared/src/            # zod schemas, types, language table, errors, sanitiser
├─ apps/
│  ├─ server/
│  │  ├─ src/index.ts        # boot: env → store → io → http
│  │  ├─ src/config.ts       # zod-validated env, exported typed config
│  │  ├─ src/http/           # routes, middleware, errorHandler
│  │  ├─ src/realtime/       # io setup, socket auth, handlers, presence port
│  │  ├─ src/services/       # message, room, translation, budget
│  │  ├─ src/providers/      # deepl, google, fake, breaker
│  │  ├─ src/store/          # prisma + memory adapters behind one port
│  │  ├─ src/security/       # rate limit, redaction, headers
│  │  ├─ scripts/            # load-smoke.ts, seed-demo.ts
│  │  └─ test/
│  └─ web/src/
│     ├─ components/         # JoinScreen, ChatRoom, MessageList, Composer, …
│     ├─ lib/                # socket, chat-store, api, session
│     ├─ i18n/               # en.json + fill()
│     ├─ App.tsx
│     └─ main.tsx, index.css
└─ infra/                    # planned only: Dockerfile, nginx.conf — not written yet
```

Only `packages/shared` may be imported by both apps. Nothing in `apps/web` may import from
`apps/server`, ever — the build must fail if it does.

---

## 5. Quickstart (valid from Phase 0 onward)

```bash
# 1. Infrastructure
docker compose up -d                                # postgres + redis

# 2. Dependencies
bun install                  # installer only; scripts run with npm (see 09 §3.2)

# 3. Configuration
cp .env.example .env         # then paste DEEPL_API_KEY
# No Docker? Set STORE=memory in .env: one process serves everything, nothing survives
# a restart, and /healthz says so. Postgres stays the durable path.

# 4. Database
npm run db:migrate

# 5. Run both apps
npm run dev                  # web :5173, server :3001

# 6. Verify
curl -s localhost:3001/healthz          # {"status":"ok","providers":{...}}
npm run test:unit
npm run lint                            # banned syntax, calls and CORS, no install needed

# 7. Optional: browser golden path (Chromium download once per machine)
bun x playwright install chromium
npm run test:e2e

# 8. Optional: full demo stack (needs Docker; without it keep STORE=memory)
npm run demo                # migrations, both servers, a seeded en/ja/pt-BR room
npm run reset               # stop them and drop the local volume
```

The health check must report provider reachability separately from process liveness. A green
`/healthz` that hides a dead translation key is a lie the demo will tell you.

---

## 6. Status board

| Phase | Scope | State |
|-------|-------|-------|
| P0 | Scaffold, contract freeze, docker, health check | ◐ scaffold + config + health done; `npm run lint` landed later as a dependency-free rule check (P5); CI runs typecheck + lint + unit tests on push and pull request (`.github/workflows/ci.yml`) — not yet seen green on GitHub, because the repository has no remote |
| P1 | Walking skeleton: one room, one language, messages persist | ◐ guest auth, rooms, send/ack, backfill, chat UI done (103 tests); the Postgres path is unverified — no Docker on this machine, so local runs use `STORE=memory` |
| P2 | Translation pipeline, cache, budget guard | ◐ fan-out, content-hash cache, same-language short-circuit, `message:translated` after the ack, the monthly/daily character budget (`usage:warning` at 80 %, neutral `budget_exhausted` degrade) and the **DeepL adapter** (`providers/deepl.ts`: host from the key suffix, `/v2/translate`, `/v2/usage`, vendor errors mapped to our codes) and the **background retry** (a failed language is re-attempted at 5 s / 20 s / 60 s and lands as a follow-up `message:translated` for the same message — no second row, no second `message:new`) and the **code-preservation pass** (FR-29: fenced/inline code, URLs, @mentions and numbers are masked with opaque tokens before the provider call and restored after it — a lost token fails that language instead of corrupting the author's text) done (210 tests); Google fallback pending. Set `PROVIDER=deepl` + `DEEPL_API_KEY` in `.env` to translate for real; the default stays `PROVIDER=fake` |
| P3 | Rooms, presence, typing, history, re-translate on demand | ◐ presence + typing with TTL and coalescing, `seq`-cursor pagination with dedupe, offline send queue, leave (with socket eviction), room list and switching, owner code rotation, profile edit, per-message language switch, on-demand translation done (171 tests); the Redis adapter + 2-node run (3.1) is not — presence is per process (ADR-015) |
| P4 | Security & resilience pass (see 05) | ◐ strict Zod on every REST body and socket event with 32 KB transport caps, the **rate limiter** (`security/rate-limit.ts`: sliding window, per-IP before auth and per-verified-user after — connect, guest auth, room create, join, send, room messages, on-demand translate, each answering `RATE_LIMITED` + `retryAfterMs`), the **CSP + HSTS/nosniff/frame-ancestors headers**, the **authorization matrix** over REST and a real socket (no token, expired, non-member, member, just-left), the **log-redaction canary** (`test/log-redaction.test.ts`: `SENTINEL-LEAK-CANARY-9931` pushed through the send and translate paths and through credential-shaped fields never appears in captured logs; the built bundle greps clean for key patterns), the **combining-mark ratio cap** in the shared sanitiser (`normalizeText` drops excess marks past 70 % of code points, so a zalgo flood degrades to readable text while Arabic, accented Latin and keycap emoji are untouched), **graceful shutdown** (`shutdown.ts`: sockets get `system:notice` `SERVER_RESTARTING`, in-flight sends drain up to 3 s, hard stop at 5 s — NFR-11), the **provider circuit breaker** (`providers/breaker.ts`: 5 consecutive failures open it for 30 s, one half-open probe closes it, `/healthz` reports an open breaker or a probe in flight without spending a call; all knobs are validated config) and the **timeout budget** (`PROVIDER_TIMEOUT_MS`, default 2 500 ms, applied to every call and proven by a hanging-provider test), plus **infrastructure hardening** (compose binds Postgres/Redis to loopback, and production boot refuses a password-less `REDIS_URL` or the published local credentials — C-21) done (257 tests); dependency audit (4.8) recorded — 19 advisories, 2 reachable at runtime (`ws`, `zod`), no bump applied ([ADR-017](./docs/11-RISK-AND-DECISIONS.md#adr-017--dependency-audit-result-record-do-not-bump-p4-task-48)) |
| P5 | Polish, accessibility, demo script, load smoke test | ◐ string catalog done (`apps/web/src/i18n/en.json` + `fill()`, no user-facing literal left in JSX — NFR-08); **keyboard path** done (5.2: join → type → send → read with Tab/Enter, focus returns to the composer after sending, the message list is a focusable scroll region, the 2 px indigo `:focus-visible` ring survives `outline-none`, the join mode control is `aria-pressed` rather than a tablist with no arrow keys, Esc closes the rooms menu and the profile editor, which focuses its name field); **honest states** done (5.5: `navigator.onLine` drives the offline banner and pill with a queued count, a queued bubble says "Will send when you're online." instead of "Sending…" and goes back to `sending` when flushed, the room being opened says "Opening…" instead of silently disabling the list, empty/failed/paused already styled); **live regions** done (5.3: the message list is `role="log"` with `aria-live="off"` so its timestamp/toggle/30-option picker are not diffed aloud, and one polite `role="status"` region announces an incoming message as "Kenji: こんにちは", using the reader's translation when it exists; author name and language fall back to the live presence snapshot so someone who joined later is not "Someone"; the typing indicator is visual-only; bubbles keep `dir="auto"`); **contrast/RTL** done (5.4: measured the shipped light and dark surfaces node by node against a composited background — muted 10–11 px copy moved from `neutral-400/500` to `neutral-600 dark:neutral-400`, 0 text failures below 4.5:1 with the lowest at 4.58:1; an Arabic message computes `direction: rtl` while the header and page stay LTR, and the composer follows the typed text with `dir="auto"`); **load smoke** done (5.6: `apps/server/scripts/load-smoke.ts` boots the real app in-process with a real but never-biting limiter — the shipped 10 connects/min per IP correctly refuses 50 loopback clients — and drives 50 sockets at 10 msg/s over real HTTP and WebSocket: 200/200 acks, p50 2.5 ms, p95 5.7 ms, p99 9 ms, max 16.7 ms, 0 errors, RSS 142 → 108 MB, against the 900 ms gate, `npm --prefix apps/server run load:smoke`); **golden path E2E** done (5.7: `@playwright/test` as a root devDependency only, under ADR-016; `e2e/golden-path.spec.ts` drives two browser contexts — Mira in English creates a room, Kenji in Japanese joins with the code — sends one message each way, checks `[ja] Good morning` and `[en] おはよう`, toggles the original both ways, then reloads and rejoins to show history is replayed while the reload itself returns to the join screen; `npm run test:e2e` passes in 4.4 s warm and 16.2 s cold, with Playwright booting both servers itself); **demo scripts** done (5.8: `npm run demo` brings up Postgres + Redis, applies migrations, starts both servers into `.demo/` logs and seeds three people in three languages through the real API and `message:send` contract, printing the join code; `npm run reset` stops them and drops the volume. The seed was run end to end against the memory API; the docker and migration half could not be exercised here because Docker is not installed); **docs pass** done (5.9: the README no longer calls the repo documentation-only, the layout shows what ships, and `npm run lint` exists now (`apps/server/scripts/lint.ts`, dependency-free, clean) while `npm run test:service` is explained rather than faked — no test drives the Postgres/Redis adapters yet; the two flagged doc/code mismatches are gone: the Original toggle is documented as `aria-pressed`, and `unicode-bidi: plaintext` is documented as what `dir="auto"` gives you, with no CSS set) |

**P6 item 6.7 shipped 2026-12-09:** read state is per member (`room_members.last_read_seq`, migration `0002_read_state`), reported over `room:read`, rendered as "Seen by N" on your own messages, and counted as `unreadCount` in `GET /api/me` for the room-list badge.

**Follow-ups shipped 2026-12-10:** the project is under git with a baseline commit; the interface follows the reader's language (`en`, `pt-BR`, `ja`, English fallback, no reload); and an account can be recovered without email — sign-up shows a one-time recovery code, `/api/auth/recover` takes handle + code + new passphrase, revokes every session and issues a new code (migration `0005_account_recovery`). 290 server tests pass. The Postgres/Redis path is still not exercised: every suite builds the memory store.

**P6 item 6.4 shipped 2026-12-09:** an author can edit their own message with **Edit** on the bubble. The text is replaced for everyone, `edited_at` is set, the translations of the old text are deleted, and the normal fan-out translates the new text again — all after the ack. Delete is the hard-delete path described next. Migration `0004_message_edit` adds the nullable `edited_at` column. 287 server tests pass, including a two-client socket test for each half.

**P6 item 6.4, delete half, shipped 2026-12-09:** an author can delete their own message with a two-click confirm on the bubble. The server removes the row **and** its translations, keeps the `seq` gap so every other message keeps its place, and broadcasts `message:deleted` to the room. Another member's attempt answers `FORBIDDEN`. **No schema change was needed** — this is a hard delete, not a tombstone. Edit and its re-translation fan-out are still open. 283 server tests pass, including a two-client socket test; the browser check is described below.

**P6 item 6.3 shipped 2026-12-09:** passphrase accounts (`POST /api/auth/sign-up`, `/sign-in`, `/claim`, `/sign-out`), `users.handle`/`passphrase_hash`, a `sessions` row behind every account token (`sid`, 7 days, `revoked_at` — checked on every verify, so sign-out kills every device) and migration `0003_accounts`. The join screen gained a collapsed sign-in panel; signing in opens the newest room, which is what makes the unread badge worth anything. A guest inside a room can press **Keep this room** and keep the room, its messages and its read state. Signed-in state was verified by hand in the browser (create account → room → message → sign out → sign in → same room and history) and by 11 tests in `apps/server/test/accounts.test.ts`. Not verified: the Postgres path (no Docker here), and there is **no password reset, no recovery codes and no magic link** — a lost passphrase loses the account. See [ADR-018](./docs/11-RISK-AND-DECISIONS.md#adr-018--durable-accounts-passphrase-first-magic-link-later-phase-63). Editing and the rest of the P6 list remain open — see [04 §8](./docs/04-PHASES.md#8-phase-6--post-hackathon-roadmap).

**P5 exit gate, measured 2026-12-09:** `npm run test:e2e` passed three times in a row from a cold
start against the `memory` store (whole run 20.9 s, 10.4 s, then a third green run; the spec body is
~3 s). That is "twice from a clean start" for the store this machine can run. The same gate on
Postgres, the 3G throttling run and the forced-disconnect run are **not** done — see [08 §4](./docs/08-TESTING.md#4-the-end-to-end-golden-path-playwright).

Update this table in the same commit that changes reality. A stale status board is worse than none.

---

## 7. How to use this doc set with an AI agent

1. Point the agent at `AGENTS.md` first — it contains the non-negotiables.
2. Give it exactly one phase task from [04-PHASES](./docs/04-PHASES.md) at a time, with the
   requirement IDs it touches.
3. Require the agent to state which files it will touch before touching them, and to run the
   phase's verification commands afterwards.
4. Review against the Definition of Done in [02-RULES §12](./docs/02-RULES.md). If it is not
   demonstrated by a command or a click, it is not done.

Full loop, prompt templates, and failure modes: [10-AI-WORKFLOW](./docs/10-AI-WORKFLOW.md).

---

## 8. Glossary

| Term | Meaning |
|------|---------|
| **Original** | The exact text the sender typed, stored once, never mutated |
| **Rendered text** | What a given reader sees: their-language translation, or the original |
| **Target language** | A reader's `preferredLanguage`; the key for translation and caching |
| **Fan-out set** | The deduplicated set of target languages among a room's online members |
| **Translation unit** | `(provider, sourceLang, targetLang, sha256(normalizedText))` — the cache key |
| **Budget** | A hard cap on billed characters per user per month and per day globally |
| **Ack** | Socket.IO acknowledgement callback; every client→server event has one |
| **clientId** | Client-generated UUID on a sent message; the idempotency key |
| **Room** | A named conversation with a join code; the Socket.IO room is `room:<id>` |
| **Presence** | Ephemeral online/typing state for a room, stored only in Redis with a TTL |

---

## 9. License & conduct

MIT for the code. Contributions: one phase task per PR, no secrets, no force-push to `main`,
and a demo path that still works if the internet is slow.
