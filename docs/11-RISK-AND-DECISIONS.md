# 11 — Risks & Decisions

Two registers: **decisions** (why the system is what it is) and **risks** (what could still go
wrong). Both are append-only; superseding a decision means adding a new ADR that references the old
one.

---

## Part A — Architecture Decision Records

### ADR-001 — Stack: React + Vite, Node + Express + Socket.IO, Postgres, Redis

**Status:** Accepted · **Date:** 2026-11-30

**Context.** A 36-hour build needs a realtime server, a UI with fast iteration, durable messages, and
coordination across more than one process. The team knows TypeScript.

**Decision.** React 18 + Vite + TypeScript + Tailwind on the client; Node 20 + Express 4 + Socket.IO
4.8 + TypeScript on the server; PostgreSQL 16 via Prisma; Redis 7 for adapter/live state.

**Consequences.**
- (+) One language end-to-end, shared Zod schemas, one `docker compose up`.
- (+) Socket.IO gives rooms, acks, reconnection, and a maintained Redis adapter for free.
- (−) No SSR — irrelevant for an authenticated chat app.
- (−) Socket.IO adds ~40 KB to the bundle and a protocol that is not raw WebSocket. Accepted.

**Alternatives rejected.** `ws` (rebuild rooms/acks/reconnect), Next.js (SSR we do not need, more
config), Elixir/Phoenix (excellent fit, but a second language and no team familiarity).

---

### ADR-002 — Translation happens server-side, on the write path

**Status:** Accepted

**Context.** Translation could run in the browser (key exposure, no shared cache) or on the server
when a reader opens a message (cost × readers).

**Decision.** The server translates immediately after persisting, once per distinct target language,
and emits translations as a follow-up event.

**Consequences.**
- (+) Keys stay server-side; one cache serves everyone; the reader does nothing.
- (+) The ack and broadcast never wait on the provider, so a slow provider does not make chat feel
  slow.
- (−) Server CPU/network carries the provider latency. Bounded by timeouts and concurrency caps.
- (−) A message can briefly appear untranslated (the shimmer state). Accepted and handled in the UI.

---

### ADR-003 — Translation cache is keyed by content hash, not message id

**Status:** Accepted

**Context.** Character-billed APIs make repeated phrases expensive; "ok", "thanks", and greetings
dominate chat.

**Decision.** Key `tr:v1:{provider}:{src}:{tgt}:{sha256(NFC-normalized text)}`, 30-day TTL.

**Consequences.**
- (+) Repeated phrases cost nothing after the first translation.
- (+) Identical text from different users shares an entry (no PII in the key).
- (−) A provider/model change needs a namespace bump (`v2`) or it serves stale-style output.
- (−) The key cannot include per-user tone/formality. If formality is added later, it joins the key.

---

### ADR-004 — One translation per distinct language, capped at five

**Status:** Accepted

**Context.** Naive fan-out is O(members). A 20-person room with 12 languages would make 12 calls per
message — unaffordable and slow.

**Decision.** `MAX_FANOUT_LANGS = 5`, chosen by member count; other languages are translated lazily
via `message:translate`.

**Consequences.**
- (+) Cost scales with *languages in use*, not people.
- (−) A rarely-spoken language sees a short delay on first read. Acceptable; it is one call.

---

### ADR-005 — Guest identity with JWT, no accounts in this cycle

**Status:** Accepted · **Revisit in Phase 6.3**

**Context.** Accounts (email, verification, reset) cost hours that do not demo anything.

**Decision.** `POST /api/auth/guest` issues a 24 h HS256 JWT; the token lives in memory; reload
re-joins.

**Consequences.**
- (+) Zero friction; a judge is in a room in 20 seconds.
- (−) No cross-device continuity, no durable budgets per person, trivial to farm new identities.
  Mitigated by IP rate limits and the global budget cap — not solved.

---

### ADR-006 — WebSocket-only transport; no sticky sessions

**Status:** Accepted

**Context.** Socket.IO needs sticky sessions for the HTTP long-polling handshake when running
multiple nodes.

**Decision.** Client sets `transports: ['websocket']`; the load balancer stays round-robin.

**Consequences.**
- (+) No sticky-session infrastructure, no "works on one node" class of bugs.
- (−) No polling fallback if a corporate proxy blocks WS. Accepted for the target audience; revisit
  if enterprise deployment appears.

---

### ADR-007 — Postgres for messages, Redis for everything ephemeral

**Status:** Accepted

**Context.** Redis is excellent at counters and presence and terrible as the only home for data a
user would miss.

**Decision.** Postgres is the source of truth for users/rooms/messages; Redis holds adapter pub/sub,
presence, typing, cache, limits, budgets, and the `seq` counter (reseedable).

**Consequences.**
- (+) Messages survive restarts and Redis flushes.
- (+) `seq` via `INCR` is atomic across nodes, which Postgres sequences alone would not give us
  per-room without contention.
- (−) Two stores to operate and to keep consistent. The only consistency-critical item is `seq`, and
  it is recoverable via `ensureSeq()`.

---

### ADR-008 — Modular monolith, not services

**Status:** Accepted

**Decision.** One deployable with hard internal layers (transport → services → providers/store);
the translation provider is behind an interface so it *could* be extracted.

**Consequences.**
- (+) One deploy, one log stream, no distributed transactions, no network hop for a 200 ms call.
- (−) Scaling is per-process, not per-component. Fine at this scale.

---

### ADR-009 — No end-to-end encryption, and we say so

**Status:** Accepted

**Context.** Server-side translation requires plaintext. E2E would require on-device MT.

**Decision.** No E2E. Disclose it in the README and in the UI ("messages are translated on our server
and sent to a translation provider"). Do not imply privacy we do not provide.

**Consequences.**
- (+) The product works.
- (−) It is unsuitable for genuinely sensitive conversations. That is a positioning constraint, not a
  bug to fix later without changing the architecture.

---

### ADR-010 — DeepL primary, Google v3 fallback, behind one interface

**Status:** Superseded in part by ADR-020 (2026-12-16): DeepL is the only translator; the Google fallback and the per-provider chain were removed.

**Context.** One provider is a single point of failure; two providers double the integration work
unless the seam is designed first.

**Decision.** `TranslationProvider` interface, chain with per-provider breaker, DeepL primary (quality
+ free tier), Google v3 when credentials exist.

**Consequences.**
- (+) A revoked key or a 429 does not end the demo.
- (−) Two code paths to test; language coverage differs per provider (`deepl: null` in the language
  table at the time; all 30 rows are mapped since 2026-12-16), so the router must be language-aware,
  not just failure-aware.

---

### ADR-011 — `seq` from Redis `INCR` before the DB insert

**Status:** Accepted

**Context.** Ordering must be agreed by all nodes. A Postgres sequence per room is awkward; a
timestamp is not monotonic across nodes.

**Decision.** `INCR seq:room:{id}` allocates the number; the row is inserted with it; gaps are legal;
the counter is reseeded from `MAX(seq)` if lost.

**Consequences.**
- (+) Gap-free order per room under concurrency, single round trip, no locks on the table.
- (−) Two operations (Redis then Postgres) instead of one. Mitigated by the unique constraint and the
  idempotency key; a failed insert burns a number, which clients tolerate.

---

### ADR-012 — `jose` for guest JWTs

**Status:** Accepted · **Date:** 2026-12-01

**Context.** ADR-005 needs HS256 sign/verify. `node:crypto` can compute an HMAC, but writing a JWT
parser by hand means owning canonical base64url decoding, `alg` confusion, and clock-skew handling —
the exact places a hand-rolled verifier fails. Dependency policy (02-RULES §2) wants an ADR for any
addition.

**Decision.** `jose` (ESM, no native code, no postinstall download) with an explicit
`algorithms: ['HS256']` on every verify.

**Consequences.**
- (+) `alg:none`, expired, future-`iat`, wrong-secret and claim-shape cases are covered by tests we
  wrote against its real behaviour, not by our own parser.
- (−) One runtime dependency in the auth path; a CVE there needs a fast bump.

**Alternatives rejected.** `jsonwebtoken` (CJS-first, larger), a 40-line hand-rolled verifier
(reviewed as crypto code, which it is), opaque random tokens in Redis (loses stateless verification
and makes the 24 h expiry a Redis concern).

---

### ADR-013 — Persistence behind a `Store` port, with a local `memory` adapter

**Status:** Accepted · **Date:** 2026-12-01

**Context.** Phase 1 needs services that can be tested, and the build machine has no Docker, so
Postgres and Redis cannot run at all locally. Untested service logic is how idempotency and ordering
bugs reach P4.

**Decision.** Services depend on `store/ports.ts` (`Store`, `SequencePort`, `IdempotencyPort`), never
on Prisma. Two adapters implement it: `prisma-store.ts` (+ Redis for `seq`/idempotency) and
`memory.ts` (+ in-memory counters). `memory` is selected by `STORE=memory`, which config refuses
when `APP_ENV=production`; `/healthz` reports `store: "memory"` and the boot log warns.

**Consequences.**
- (+) The message/room rules have one implementation and are covered by 103 tests with no database.
- (+) Adding the Redis adapter for Socket.IO in P3 stays a parameter, not a rewrite.
- (−) A second adapter can drift from Prisma's semantics (nullability, unique violations). The
  contract tests assert the behaviour both must share; the Postgres path is only run where Docker
  exists, and that gap is recorded in the risk register rather than hidden.

---

### ADR-014 — Rollup via `@rollup/wasm-node` override

**Status:** Accepted · **Date:** 2026-12-01

**Context.** Both `vite` (web dev/build) and `vitest` (unit test runner) depend on `rollup`, which
loads a platform-specific native `.node` addon (`@rollup/rollup-win32-x64-msvc`). On Windows
machines with Application Control / Smart App Control enabled, `rollup.win32-x64-msvc.node` is
blocked with `ERR_DLOPEN_FAILED`, preventing both the local web preview and the unit test suite from
starting.

**Decision.** Override `rollup` to `npm:@rollup/wasm-node@4.69.1` in root `package.json`
`overrides`. `@rollup/wasm-node` runs pure WebAssembly inside Node.js with no native `.node` binary
and no runtime server or client bundle footprint (build/test tooling only).

**Consequences.**
- (+) `vite` and `vitest` run natively on Windows without relaxing Application Control policies.
- (+) No application runtime code or production bundle changes.
- (−) Rollup builds run slightly slower than the native addon; acceptable for hackathon/local scale.

**Alternatives rejected.** Weakening Windows Application Control policies globally, or replacing Vite
with a custom bundler (violates ADR-001).

---

### ADR-015 — Presence and typing behind a `PresencePort`, in-process in this phase

**Status:** Accepted · **Date:** 2026-12-01

**Context.** P3 needs online presence (FR-31) and typing indicators (FR-32). Both are ephemeral:
`presence:room:{roomId}:{userId}` lives 30 s, `typing:{roomId}:{userId}` lives 3 s (docs/07 §6).
The deployment target uses Redis, but the P3 development machine has no Docker and therefore no
Redis, and the Socket.IO Redis adapter (`@socket.io/redis-adapter`) would be a new dependency
(AGENTS.md hard rule 1: no new dependencies without an ADR).

**Decision.** Presence and typing live behind a `PresencePort` interface
(`apps/server/src/realtime/presence.ts`) with one implementation: an in-process store with a
lazy sweep, TTLs and 2 s broadcast coalescing. Presence is tracked per socket, so one user with two
tabs stays online until the last tab disconnects. Socket handlers depend on the port only.

**Consequences.**
- (+) FR-31/FR-32 are implemented and unit-tested with an injected clock; no new dependency.
- (+) Swapping in a Redis implementation is a change to one factory, not to any handler.
- (−) Presence and typing are **per process**: two nodes each see only their own sockets, and a
  member connected to node A shows offline to node B. Acceptable while the app runs as one node;
  the Redis adapter + a Redis-backed port land together in the P4/NFR-04 work.
- (−) 2-node broadcast (P3 task 3.1) is **not** verified — there is no Redis on this machine to
  run it against. It stays open in the status board rather than being claimed as done.

**Alternatives rejected.** Adding `@socket.io/redis-adapter` now (a new dependency with no way to
verify it here), or faking multi-node presence with a shared file (not a real coordination story).

---

### ADR-016 — `@playwright/test` as the only E2E dependency (P5 task 5.7)

**Status:** Accepted · **Date:** 2026-12-07

**Context.** P5 task 5.7 asks for a golden path: two browser contexts, two languages, one message
each way, the original toggle and a reload. The unit suites drive services and a real socket server,
but nothing exercises the shipped React app against it, so the join form, the socket wiring and the
bubble rendering are only covered by manual passes. A browser driver is a new dependency, which
AGENTS.md rule 1 forbids without an ADR and approval.

**Decision.** Add `@playwright/test` as a root **devDependency** only (never shipped to the browser
or the server bundle), with a root `playwright.config.ts` that starts both dev servers itself
(`STORE=memory`, `PROVIDER=fake`) and one spec in `e2e/`. Chromium is the only browser installed:
the product targets modern evergreen browsers and the suite exists to catch integration breaks, not
cross-browser drift.

**Consequences.**
- (+) The golden path is executable and repeatable: `npm run test:e2e`.
- (+) No runtime dependency is added; the published bundles are unchanged.
- (+) `webServer.reuseExistingServer` means a developer with `npm run dev` already running does not
  pay a second boot.
- (−) Chromium must be downloaded once per machine (`bun x playwright install chromium`); CI needs
  the same step.
- (−) The suite needs a working loopback stack. It runs `STORE=memory`, so it says nothing about
  Postgres or Redis; those stay covered by the (unverified) service tests.
- (−) Playwright is pinned to the lockfile like every other dependency; an upgrade follows the same
  audit/review path as 4.8.

**Alternatives rejected.** A hand-rolled `socket.io-client` script (already covered by
`load-smoke.ts` and the socket tests; it cannot see the React app), or jsdom-style component tests
(would need a second test stack and still not render the real socket path).

---

### ADR-017 — Dependency audit result: record, do not bump (P4 task 4.8)

**Status:** Accepted · **Date:** 2026-12-09

**Context.** P4 task 4.8 asks for a dependency audit and a pin review. AGENTS.md rule 1 forbids any
addition or bump without an ADR and human approval, so the audit must end in a written decision,
not in a silent `update`.

**Decision.** Record the audit output and apply no version change in this commit.

`bun audit` (bun 1.4.2, 2026-12-09) reports **19 advisories: 3 critical, 5 high, 10 moderate, 1 low**
over 4 workspaces. They fall into three groups:

| Group | Packages | Reaches production? | Action |
|-------|----------|--------------------|--------|
| **Runtime** | `ws@8.21.3` (via `socket.io-adapter`), `zod@3.25.76` | Yes | Needs a decision (below) |
| **Build/test only** | `tinypool`, `vitest`, `@vitest/mocker`, `esbuild`, `launch-editor`, `vite@5/6` | No — never in the server image or the web bundle | Track; bump with the next toolchain move |
| **CLI only** | `deepmerge-ts`, `effect` (via the local `prisma` CLI) | No — dev tool, not shipped | Track |

Why the runtime pair is not urgent, and what each one needs:

- **`ws` — memory exhaustion via unbounded automatic pong replies (GHSA-37g9-w4hg-h9qr, fixed in
  8.23.0).** Our lockfile already resolves `ws@8.23.1` for one path and `8.21.3` for
  `socket.io-adapter`. A fix inside the existing `^8` range is a lockfile bump, not a major change.
  It needs approval because it changes a shipped package; it is the first item to apply.
- **`zod@3.25.76` — memory exhaustion while validating oversized constrained collections
  (GHSA-mrhx-c7xc-m3w5, fixed in 4.6.6).** The fix is a **major** upgrade (3 → 4) that touches every
  schema in `packages/shared`. Mitigation already in place: every ingress schema caps its strings and
  arrays, and the 32 KB transport cap rejects oversized frames before a parse. The remaining exposure
  needs a payload the transport already refuses. Revisit with a dedicated zod 4 ADR, not inside P4.

The dev-only group is a real risk only to a developer's own machine (the Vite dev server, the Vitest
UI, and the editor launcher all bind loopback here). None of it is installed by `npm run build`, and
none is present in `apps/web/dist` or the server image.

**Pin review.** Runtime versions are caret ranges in `package.json` but `bun.lock` is committed and
the Dockerfile installs with `--frozen-lockfile`, so the shipped set is exact. `rollup` is pinned by
an exact-version override (ADR-014). No `postinstall` download exists in the runtime path. Nothing
changed.

**Consequences.**
- (+) The audit is a written artifact with a named owner action, not a forgotten terminal scroll.
- (+) No unverified upgrade lands the day before a demo.
- (−) Two runtime advisories stay open until someone approves the `ws` bump and plans zod 4. R-16
  and the status board say so.

**Alternatives rejected.** `bun audit fix --latest` (would cross majors — `zod` 4, `vite` 7 — with no
review, against rule 1), and `bun audit fix` inside ranges (still a shipped-package change without
approval; the same approval gates it).

---

### ADR-018 — Durable accounts: passphrase first, magic link later (Phase 6.3)

**Status:** Accepted for the passphrase slice · **Date:** 2026-12-09 · **Implemented:** 2026-12-09

**First slice as shipped (differs from the plan below in four places).** Owner chose "keep it simple",
so rules 1, 2, 3, 5, 7 shipped:

- **Claim is one button, not a form upgrade.** Rule 1 ships as `POST /api/auth/claim` plus a "Keep
  this room" button in the chat header. It takes only `handle` and `passphrase`: a guest that wants a
  different display name edits its profile afterwards, so the route has one job.

- **No recovery codes** and no email. A lost passphrase loses the account. This is a documented gap,
  not an accident: the alternatives (recovery codes, magic link) each need a decision the owner has
  not made yet.
- **No refresh token.** The access JWT lives **7 days** and carries `sid`. Revocation is the
  `sessions` row (`revoked_at`), checked by `createTokenService` on every verify; a 15-minute token
  plus rotation would shrink the theft window but needs a refresh flow nobody asked for.
- **One session table, no `token_hash`/`user_agent`/`ip_hash` columns.** The JWT is the only
  credential, so there is nothing to hash; sign-out revokes every row for the user.
- **Budgets are unchanged.** Accounts still use the per-user counter as a guest does; the account
  tier needs a price decision.

Still open from this ADR: magic link (6.3b), recovery codes, per-session revocation, and a cleanup
job for expired `sessions` rows.

**Context.** ADR-005 gave every visitor a guest JWT that lives in memory for 24 h. It costs nothing to
enter a room, but a user cannot return: a reload makes a new person, their rooms are gone, their
budget resets, and the unread badge shipped in 6.7 can never be seen. Phase 6.3 asks for durable
identity and session revocation.

Two ways to prove identity were on the table:

| | Passphrase | Magic link |
|---|---|---|
| What the user needs | A handle and a secret they remember | Access to a mailbox |
| New npm dependency | **None** — `node:crypto` `scrypt` and `randomBytes` | None if sent over `fetch` |
| External service | **None** | **Yes: an email provider + verified sender domain** |
| Works on this machine today | Yes, fully testable | No — needs a vendor account and a real mailbox |
| Recovery when the secret is lost | Recovery codes printed at sign-up | A new link |
| Main risk | Credential stuffing, weak passphrases | Mailbox compromise, link forwarding, deliverability |

An email provider is not available through the service catalog connected to this project, so magic
link cannot be built and verified here without a new vendor account, a sending domain and DNS work.
That is a decision for the project owner, not a detail to bury in code.

**Free-tier facts (checked 2026-12-09).** Resend: 3,000 emails/month, 100/day, no card. Brevo:
300/day (≈9,000/month), no card, sending starts after account approval. Postmark's free tier is
100/month and is for testing only. Every one of them needs a **verified sender domain** to reach
real inboxes; without a domain you can only send to your own test addresses. So magic link costs
$0 in fees for a demo, plus one domain (~$10–15/year) if real people must receive the links.

**Decision.** Ship **passphrase accounts** in 6.3; recovery codes and the magic-link flow (6.3b) are
deferred until the owner chooses an email provider or a recovery tier.

Rules that come with it:

1. **A guest can claim the identity they already have.** `POST /api/auth/claim` sets a handle and a
   passphrase on the existing `users` row. Rooms, messages, budgets and read markers stay, because
   they are already keyed by `userId`. No data migration, no second account.
2. **`scrypt` from `node:crypto`**, parameters stored in the hash string (`scrypt$N$r$p$salt$hash`), so
   the cost can rise later without invalidating old rows. Target ≈ 60–100 ms per verify.
3. **Sign-in is uniform.** Unknown handle and wrong passphrase take the same path and return the same
   `AUTH_BAD_CREDENTIALS`, and the handler always runs one `scrypt` (against a dummy hash when the
   handle is unknown), so timing does not reveal which handles exist.
4. **Sessions are revocable.** The access JWT drops to **15 minutes** and gains `sid`. Every verify
   checks `sessions.revoked_at IS NULL` (indexed primary-key read). A refresh token, stored only as
   `sha256(token)`, rotates on every refresh; a reused old refresh token revokes the whole session
   family, which is the standard theft signal.
5. **Sign out everywhere** is one endpoint, one `UPDATE sessions SET revoked_at = now()`.
6. **Recovery codes**: 8 codes, shown once, stored as scrypt hashes, single use. This replaces email
   reset without a vendor. **Shipped 2026-12-10 as one rotating code**, not eight: one code is shown
   at sign-up or claim, `/api/auth/recover` replaces it, and every session is revoked. Eight codes
   would need a table and a "which are left" screen for no extra safety once the code is 80 bits and
   replaced on use. No new dependency, no vendor, no email.
7. **Guests stay.** `POST /api/auth/guest` is unchanged, and rooms remain joinable by code. Accounts
   are an upgrade, not a gate — the demo path still works with no sign-up.
8. **Budgets become real.** A guest keeps `BUDGET_GUEST_MONTHLY_CHARS`; an account gets
   `BUDGET_USER_MONTHLY_CHARS`, and the existing per-user counter already keys on `userId`.

**Cost of the decision.**

- (−) One extra indexed read on every authenticated request and socket handshake (the session row).
  At this scale it is under 1 ms; it is still a change to a path that was purely stateless.
- (−) A forgotten passphrase without recovery codes means a lost account. The UI must say so at
  sign-up, and the codes must be downloadable before the first room is opened.
- (−) Passphrases are a credential to store and to breach. `scrypt` with a per-row salt and a uniform
  error is the floor, not a ceiling; this project still has no MFA.
- (+) No vendor, no sending domain, no per-email quota, no new npm package (AGENTS rule 1 stays
  satisfied without an exception).
- (+) Fully testable on a machine without Docker or a mailbox.

**Alternatives rejected.** Magic link now (cannot be verified here; needs a vendor choice and DNS),
keep guest-only (6.7 already shows the dead end), OAuth with Google/GitHub (a third-party account
becomes a login requirement, and redirect URIs need a public origin).

**Open questions for the owner.** (a) Passphrase or magic link? (b) If magic link, which provider
(Resend and Brevo both have free tiers; Postmark is paid)? (c) Is a handle enough, or must an email
address be collected later for reset?

---

### ADR-019 — Self-hosted MT behind the LibreTranslate HTTP contract (Phase 6.8)

**Status:** Superseded by ADR-020 (2026-12-16) · **Date:** 2026-12-15

**Context.** ADR-009 accepts no end-to-end encryption because server-side translation needs
plaintext, and every message currently leaves for DeepL. Phase 6.8 wants the translation model on
our own machine so the text can stay in our infrastructure and the bill stops growing per character.
No model server runs on this machine, and an SDK or a model runtime would be a new dependency
(AGENTS.md rule 1).

**Decision.** Add `PROVIDER=selfhosted` and one adapter, `apps/server/src/providers/self-hosted.ts`,
that speaks the **LibreTranslate HTTP contract** with `fetch` only:

- `POST {SELF_HOSTED_MT_URL}/translate` with `{ q, source, target, format: "text", api_key? }`,
  answered by `{ translatedText, detectedLanguage?: { language } }`.
- `GET {SELF_HOSTED_MT_URL}/languages`, answered by `[{ code, name }]`, used by `/healthz`.
- `SELF_HOSTED_MT_URL` is required when `PROVIDER=selfhosted`; `SELF_HOSTED_MT_API_KEY` is optional
  and travels in the JSON body, never in a URL or a log line.
- The adapter is wrapped in the existing breaker (ADR-010), and vendor failures map to our codes as
  in `deepl.ts`.
- Language codes are reduced to their base form (`pt-BR` → `pt`, `zh-CN` → `zh`), because
  LibreTranslate-style servers use short codes. `supports()` accepts every language in the shared
  table: the model, not a vendor table, decides what it can serve.

DeepL stays the default. `selfhosted` is a server-level choice only; it is not offered as a per-room
preference (6.6) yet.

**Consequences.**
- (+) No new dependency, no vendor account and no per-character bill; the text can stay in-house.
- (+) Testable without a model: `fetch` is injected, so the wire contract and every error path are
  covered by unit tests.
- (−) The model server itself is **outside this repo** and is not provided here. Until one runs,
  `PROVIDER=selfhosted` reports `PROVIDER_UNAVAILABLE` on every call.
- (−) There is no per-language capability check, so a language the model lacks fails at the server
  and degrades like any provider error (FR-19).
- (−) Base-code mapping loses the region: `zh-CN` and `zh-TW` both become `zh`.
- (−) Not verified against a live server on this machine; only the HTTP contract is tested.

**Alternatives rejected.** A vendor SDK (a new dependency for one POST), a bespoke Marian/FastAPI
JSON shape (more code, no benefit over the common contract), the Argos package (dependency plus a
model download), an OpenAI-compatible endpoint (a different contract; it can become a second adapter
later without changing this one).

---

### ADR-020 — DeepL is the only translator (2026-12-16)

**Status:** Accepted · **Date:** 2026-12-16 · Supersedes ADR-019 and the Google fallback part of ADR-010.

**Context.** The owner chose "keep DeepL only translator". The Google fallback was never implemented
and needed a Cloud key with billing; the self-hosted adapter (ADR-019) had no model server and no
real translation behind it. The room translator picker offered only "Server default" and "DeepL" on a
DeepL deployment, which is a choice without a difference.

**Decision.** DeepL is the only real translator. `PROVIDER` accepts `deepl` or `fake`; `fake` stays
for tests and offline work. The self-hosted adapter and its test, the Google config fields and
pending-provider branch, the Google code column in `packages/shared/src/languages.ts` and the
`google` value of `PROVIDER_PREFERENCES` are removed. The web **Translation** panel loses the
translator dropdown and keeps the wrong-translation reports. The room settings API
(`GET|PUT /api/rooms/:id/settings`) stays, limited to `default` and `deepl`.

**Consequences.**
- (+) One provider to configure, test and monitor; no dead option in the UI; no env vars for vendors
  that cannot be reached.
- (−) No automatic failover when DeepL is down, rate-limited or out of quota: messages arrive with
  the original and `translation.status = "failed"`, and the background retry still runs.
- (−) All 30 languages in the table have a DeepL code (verified 2026-12-16 against the live API,
  including Arabic, Hebrew, Hindi, Thai and Vietnamese). A future `deepl: null` or unknown code has no
  fallback: the original is shown and the translation is reported as unavailable.

---

## Part B — Risk register

Scoring: probability × impact, both L/M/H. Owners are roles, not names, so the register survives
people leaving.

| ID | Risk | P | I | Score | Mitigation | Owner | Trigger to act |
|----|------|---|---|-------|-----------|-------|----------------|
| R-01 | Provider key gets leaked or committed | M | H | **H** | Env only, bundle grep in CI, checklist item, rotate-first incident runbook | Backend | Any grep hit |
| R-02 | Translation cost explodes (spam or bug) | M | H | **H** | Per-user + global budgets, fan-out cap, rate limits, idempotency | Backend | `billedChars/min` > 10× median |
| R-03 | Provider latency makes chat feel slow | M | M | M | Timeouts, cache, ack-before-translate, degraded state | Backend | `translation_ms` p95 > 1.5 s |
| R-04 | Duplicate messages on reconnect | M | H | **H** | `clientId` idempotency (Redis + unique constraint), client dedupe | Backend | Any duplicate in QA |
| R-05 | Message ordering breaks across two nodes | L | H | M | Redis `INCR` + `unique(roomId, seq)` + 2-node test | Backend | P3 exit test |
| R-06 | Redis loss duplicates `seq` | L | H | M | `ensureSeq()` reseed on missing key | Backend | Redis restart |
| R-07 | Free-tier quota exhausted mid-demo | M | H | **H** | Cache, fan-out cap, budget, warm cache before demo, degraded delivery (no second provider, ADR-020) | Backend | Usage > 70 % |
| R-08 | Provider account approval delayed | M | H | **H** | Apply at P0; build against the fake provider; DeepL only since ADR-020 | Lead | No key by P1 |
| R-09 | Scope creep eats the security phase | **H** | H | **H** | Phase gates, "cut list" per phase, P4 > P5 rule | Lead | Any P4 task starting late |
| R-10 | Team member unavailable | M | M | M | Docs are the interface; one phase per person; no single-owner knowledge | Lead | Any absence |
| R-11 | XSS via message rendering | L | H | M | Text-only rendering, no `dangerouslySetInnerHTML`, CSP | Frontend | Any HTML path added |
| R-12 | Non-member reads a private room | L | H | M | Membership check on every path, authorization matrix test | Backend | Any 200 for a non-member |
| R-13 | Unicode/bidi attack breaks the UI | M | L | L | Strip bidi/zero-width, `dir="auto"`, combining ratio cap | Frontend | QA step 12 |
| R-14 | Demo environment differs from local | M | M | M | Deploy at P4, not at P5; checklist; same env schema | DevOps | First deploy |
| R-15 | Judge's network is hostile | M | M | M | Offline queue, honest states, pre-warmed demo room, local fallback demo | Lead | Rehearsal |
| R-16 | Dependency vulnerability | L | M | L | Audit per phase, locked deps, no postinstall binaries. Audit run 2026-12-09: 19 advisories, 2 reachable at runtime (`ws`, `zod`) — ADR-017 | Backend | Audit output |
| R-17 | Language coverage gap (e.g. DeepL lacks a language) | M | M | M | `deepl: null` gates a language; all 30 table languages are mapped (2026-12-16); an unmapped code fails as `TRANSLATION_FAILED` with the original shown | Backend | DeepL drops a language or user reports bad output |
| R-18 | Translation quality is poor for code/jargon | H | M | M | Skip translation for fenced code (FR-29), glossary in Phase 6 | Product | Demo feedback |
| R-19 | Accessibility regressions from a chat that moves | M | M | M | `aria-live="polite"`, focus never stolen, keyboard path tested | Frontend | P5 a11y pass |
| R-20 | Docs drift from code | **H** | M | **H** | Contract changes in the same PR; status board updated; P5.9 doc pass | Lead | Any PR touching an event |
| R-21 | Budget counters reset by a Redis flush → overspend | L | M | L | Accept; global cap is the backstop; reseed counters conservatively | Backend | Redis restart |
| R-22 | Provider returns malformed/partial translation | L | M | L | Zod-validate the response, treat as unavailable, deliver original | Backend | Any parse error |

### Top three to watch

1. **R-09 scope creep** — the most likely reason this project fails to ship the security work.
2. **R-02/R-07 cost** — the most likely reason the demo dies in front of judges.
3. **R-20 docs drift** — the most likely reason the next agent session builds the wrong thing.

---

## Part C — Known limitations (state them, do not hide them)

| # | Limitation | Effect |
|---|-----------|--------|
| L-01 | No E2E encryption | Not suitable for confidential content (ADR-009) |
| L-02 | Guest-only identity | No cross-device continuity, farmable budgets (ADR-005) |
| L-03 | No edit/delete | Typos are permanent for the retention window |
| L-04 | UI chrome in 30 of 30 languages, none reviewed | Every language has a hand-written catalog, and no native speaker has reviewed any of them (NFR-08 is a catalog, not translations). The `ar` and `he` right-to-left layouts were checked in a browser across the header, room menu, profile panel and message bubbles (2026-12-15) |
| L-05 | 30-day retention | History disappears; no export |
| L-06 | No moderation tools | Public rooms rely on join-code secrecy |
| L-07 | No offline-first sync for the web app | Refresh requires connectivity |
| L-08 | Translation quality is provider-dependent | The room glossary and per-room provider choice are the only tuning knobs; no model fine-tuning |
| L-09 | Presence and typing are per process (ADR-015) | With more than one node, members on another node appear offline until the Redis-backed port lands |
| L-10 | Room switching is UI-only state, not a route | A reload returns to the join screen (ADR-005 keeps the token in memory only), so reopening a room means picking it from the list after rejoining |
