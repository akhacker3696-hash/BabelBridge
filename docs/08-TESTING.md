# 08 — Testing & QA

**Principle:** tests exist to protect the four things that break in a realtime product —
ordering, idempotency, authorization, and degradation. Everything else is optional under time
pressure. A test that needs the internet is a flaky test and is not allowed in CI.

---

## 1. Test pyramid (and where we deliberately stop)

| Layer | Tool | Count target | Runs in |
|-------|------|-------------|---------|
| Unit (pure logic, schemas) | Vitest | 40–60 | CI + pre-commit |
| Service (DB + Redis, fake provider) | `verify:durable` against a live server | 1 script | Manually (needs Postgres + Redis) |
| Contract (socket events, acks) | Vitest + `socket.io-client` against a real server | 8–12 | CI |
| End-to-end golden path | Playwright | 1–2 | CI (headless) + manually before demo |
| Load smoke | `autocannon`/custom script | 1 scenario | Manually at P5 |

**Not worth it here:** visual regression, mutation testing, 90 % coverage gates. Coverage is a
diagnostic, not a goal; a line covered by a test that asserts nothing is worse than uncovered code
because it looks safe.

---

## 2. What must be tested (by requirement)

| Test ID | Covers | Asserts |
|---------|--------|---------|
| T-AUTH-01 | FR-01 | Guest auth returns a token with `sub`, `exp` 24 h, valid signature |
| T-AUTH-02 | FR-02 | Expired token ⇒ socket `connect_error` code `AUTH_EXPIRED` |
| T-AUTH-03 | C-02 | `alg:none` token rejected |
| T-AUTH-04 | FR-37 | Sign-up returns a non-guest session whose token reads `/api/me`; a used handle ⇒ 409 `HANDLE_TAKEN`; a 5-char passphrase ⇒ 400 |
| T-AUTH-05 | FR-37, C-07 | Wrong passphrase and unknown handle both ⇒ 401 `AUTH_BAD_CREDENTIALS` |
| T-AUTH-06 | FR-37 | Account creates a room, signs out, signs in fresh ⇒ the same room id is in `/api/me`; a `sid` token with no session checker is refused |
| T-AUTH-07 | ADR-018 | Sign-out ⇒ every token of that user gets `SESSION_REVOKED`; a guest token still works |
| T-AUTH-09 | FR-40 | Sign-up returns a well-formed recovery code; `/recover` with it (lowercase, padded) resets the passphrase, kills the old token, refuses the old passphrase and the same code twice; a wrong code and an unknown handle give the same 401; a malformed code gives 400 |
| T-AUTH-10 | FR-42 | The devices list marks the caller and the other browser separately; revoking another device kills its token (`SESSION_REVOKED`) and leaves the caller signed in; another account's `sid` and an already-revoked `sid` both answer `404`; a non-UUID `sid` answers `400`; a guest sees an empty list |
| T-AUTH-08 | FR-37 | Guest creates a room, claims ⇒ the new token sees that room and later sign-ins see it too; a used handle ⇒ 409; a second claim ⇒ 403 |
| T-ROOM-01 | FR-05 | Code is 8 chars from the allowed alphabet, unique under 1 000 creates |
| T-ROOM-02 | FR-06 | Unknown code ⇒ `ROOM_NOT_FOUND`, rate-limited caller ⇒ `RATE_LIMITED` |
| T-ROOM-03 | FR-11 | Non-member `GET /rooms/:id/messages` ⇒ 403 |
| T-ROOM-04 | FR-10 | Rotate code: old code fails, new code works |
| T-MSG-01 | FR-14 | Order is by `seq`, ascending, across two concurrent senders |
| T-MSG-02 | FR-15 | Same `clientId` twice ⇒ one row, one broadcast, `duplicate: true` |
| T-MSG-03 | FR-13 | 2001 chars ⇒ `MESSAGE_TOO_LONG`; empty after trim ⇒ `MESSAGE_EMPTY` |
| T-MSG-04 | FR-16 | PT author + JA reader ⇒ reader's payload has `ja` translation |
| T-MSG-05 | FR-19 | Provider throws ⇒ message delivered with `status: "failed"`, original intact |
| T-MSG-06 | FR-38 | Author deletes ⇒ row and translations gone, other members hear `message:deleted`, the next message gets `seq + 1`; a non-author gets `FORBIDDEN` |
| T-MSG-07 | FR-39 | Author edits ⇒ text and `editedAt` change, `seq` does not, old translations are gone, the other client hears `message:edited` and then a fresh `message:translated`; a non-author gets `FORBIDDEN`; an edit re-translates from the message's stored source language, not the editing session's language |
| T-MSG-08 | FR-43 | Editing twice keeps `v1` then `v2`, oldest first, and not `v3`; a member who is not the author may read it; a non-member gets `ROOM_NOT_MEMBER`; another room's id and an unknown id get `MESSAGE_NOT_FOUND`; deleting the message removes the history |
| T-TR-01 | FR-24 | 4 members, 2 distinct languages ⇒ 2 provider calls (fake counts calls) |
| T-TR-02 | FR-25 | Identical text twice ⇒ 1 provider call |
| T-TR-03 | FR-26 | `src === tgt` ⇒ 0 provider calls, `status: "same"` |
| T-TR-04 | FR-27 | Provider timeout ⇒ original delivered with `status: "failed"` and a background retry; no fallback provider (DeepL only, ADR-020) |
| T-TR-05 | FR-28 | Budget at cap ⇒ 0 calls, `status: "budget_exhausted"` |
| T-TR-06 | FR-29 | Fenced code survives translation unchanged |
| T-TR-08 | FR-48 | A 240+ character message is split into parts that join back to the exact text (`<= 4` parts); a short message and a single long sentence stay one part; the fan-out calls once per part, `message:partial` carries the growing text in order and stops one event early; the stored row is the whole message; a repeat is served from the per-part cache; a failing part fails the language, never a half message. Client store (`test/chat-store.test.ts`): parts grow the text, a failed language drops the draft and shows the original as `failed`, other languages stay, a late part cannot undo a failure, and a retry replaces it |
| T-TR-07 | FR-44 | A room term is masked before the provider call and restored as written; the same text under a different glossary is a new cache entry; the fan-out and the single-message path both apply the room's list; a member cannot write it, a stranger cannot read it; a one-letter term and 51 terms are rejected |
| T-TR-09 | FR-27 | The owner sets the room translator and the new choice reaches the fan-out, the on-demand `message:translate` and the retry; the cache stays keyed per vendor, so switching back is a cache hit rather than the other vendor's text; a member, a stranger and an unreachable vendor are refused; a room whose vendor disappeared falls back to the server default (`test/translation-room-provider.test.ts`, `test/room-trust.test.ts`) |
| T-TR-10 | FR-27 | A member flags one stored translation; two presses make one row; a language with no stored translation is `VALIDATION_ERROR`; a stranger, another room and a non-owner reader are refused; the list shows the original and the translated text; a deleted message takes its flags (`test/room-trust.test.ts`) |
| T-RET-01 | 6.9 / docs/07 §5 | Expired messages are deleted in bounded batches with their translations, edits, flags and reports; a message inside the window survives; the memory adapter's cascade matches the database's (`test/retention.test.ts`) |
| T-RET-02 | 6.9 / docs/07 §5 | Rooms with no messages are archived after 7 days and never twice; a room is deleted only once its archive is 30 days old, with memberships and messages; idle guests with no messages are deleted, authors, accounts and recent guests stay; the job logs counts only, runs on its interval, and stops cleanly (`test/retention.test.ts`) |
| T-I18N-01 | FR-41, NFR-08 | Every language in `packages/shared/src/languages.ts` (30 today) has one `.json` file, imported by `apps/web/src/i18n/index.ts`; each catalog has exactly the keys of `en.json`, no empty value, and the same `{placeholders}` per key; the product name stays untranslated (`test/ui-catalogs.test.ts`) |
| T-I18N-02 | 6.11 | Every `apps/web/src/**/*.tsx` string literal uses logical direction utilities (`ps`/`pe`, `start`/`end`, …); the only physical left/right classes allowed are the two speech-bubble tail corners in `MessageList.tsx`, chosen from the interface direction (`test/rtl-layout.test.ts`) |
| T-RT-01 | FR-33 | Offline 20 s + 5 messages ⇒ 5 unique, ordered, after reconnect |
| T-RT-02 | NFR-04 | 2 nodes + Redis adapter ⇒ exactly one `message:new` per client |
| T-RT-03 | FR-31 | Presence expires within 30 s of a hard disconnect |
| T-MOD-01 | FR-47 | A 51st member gets `ROOM_FULL`, an existing member still rejoins, and the owner is among the 50 |
| T-MOD-02 | FR-46 | A muted member gets `MUTED` on send and on edit, `listMembers` shows the flag, unmuting restores both, a rejoin keeps the mute |
| T-MOD-03 | FR-46 | A member, a stranger, a self-mute and an unknown target are refused (`FORBIDDEN`, `ROOM_NOT_MEMBER`, `FORBIDDEN`, `MEMBER_NOT_FOUND`) and nothing changes |
| T-MOD-04 | FR-45 | Two flags from one member make one row with the first reason; your own message, a stranger, another room and a non-owner reader are refused; a deleted message takes its flags |
| T-SEC-01 | C-06 | Payload with `userId` ⇒ `VALIDATION_ERROR` |
| T-SEC-02 | C-08 | 11 sends in 10 s ⇒ `RATE_LIMITED` with `retryAfterMs` |
| T-SEC-03 | C-12 | Bidi override stripped; empty-after-strip ⇒ `TEXT_REJECTED` |
| T-SEC-04 | C-11 | Canary text never appears in captured logs |
| T-PERF-01 | NFR-01 | 50 sockets, 10 msg/s: p95 delivery ≤ 900 ms |

---

## 3. Test doubles

### 3.1 Fake provider (mandatory)

```ts
// apps/server/test/fakes/provider.ts
export const fakeProvider = (opts: { fail?: 'timeout' | '5xx' | '429'; latencyMs?: number } = {}) => {
  let calls = 0;
  return {
    name: 'deepl' as const,
    supports: () => true,
    calls: () => calls,
    async translate(input: { text: string; targetLang: string }) {
      calls++;
      if (opts.latencyMs) await new Promise(r => setTimeout(r, opts.latencyMs));
      if (opts.fail === 'timeout') throw new ProviderError('PROVIDER_TIMEOUT');
      if (opts.fail === '5xx') throw new ProviderError('PROVIDER_UNAVAILABLE');
      if (opts.fail === '429') throw new ProviderError('PROVIDER_RATE_LIMITED');
      return { text: `[${input.targetLang}] ${input.text}`, detectedSourceLang: 'pt',
               provider: 'deepl' as const, billedChars: input.text.length };
    },
    async healthCheck() { return { ok: !opts.fail, detail: opts.fail }; },
  };
};
```

The `[lang] text` shape makes assertions trivial and obvious. Provider call counts are the primary
assertion for FR-24/25/26 — if you cannot count calls, you cannot prove the cost model.

### 3.2 Infrastructure

- Use the same `docker-compose.yml` services, with a **separate database per test worker**
  (`DATABASE_URL` + `_test_<worker>`), migrated once, truncated between suites.
- Flush a dedicated Redis DB index (`REDIS_URL` with `/15`), never the dev one.
- Tests must run in any order. No test depends on another's leftovers.

---

## 4. The end-to-end golden path (Playwright)

`e2e/golden-path.spec.ts`, run with `npm run test:e2e` (ADR-016). One spec, two isolated contexts,
two languages, one room:

```
1. Mira (en) opens the app, creates a room, and the join code is read from the header
2. Kenji (ja) joins with that code alone
3. Mira sends "Good morning": Kenji's bubble reads "[ja] Good morning"
4. Kenji replies "おはよう": Mira reads "[en] おはよう", marked as translated from Japanese
5. Mira toggles the original to the exact Japanese and back, both directions
6. Mira reloads: the app returns to the join screen (the token is memory-only, L-10), and
   rejoining with the code replays both messages in order
```

Assertions are on visible text, never on implementation details. By default the config starts the
API with `STORE=memory` and `PROVIDER=fake` — the fake answers `[target] text`, so "translated" is unambiguous and free —
and `playwright.config.ts` starts both dev servers itself. Chromium is installed once per machine
(`bun x playwright install chromium`); traces and screenshots of a failure land in `test-results/`.

CI (`.github/workflows/ci.yml`) runs typecheck, lint and the unit suite, but not this spec: it needs a browser download and both dev servers. The golden path is a local pre-demo gate, not a merge gate.

**Measured 2026-12-09** (cold start, no dev server running, `memory` store): three consecutive green
runs, whole-command times 20.9 s and 10.4 s, spec body 3.5 s / 3.1 s. Each run kills the servers it
started, so run *n+1* also starts from an empty store — that is what makes the repeat meaningful.
The [Vite](https://vite.dev) dev proxy prints `ws proxy socket error: write ECONNABORTED` while the
browser contexts close during teardown. It is the proxy noticing its own client vanish, not a test
failure; both runs exit 0. Do not chase it.

**Measured 2026-12-12 on Postgres.** With a real PostgreSQL 16.4 + Redis 5.0.14.1 running
locally and the API started with `STORE=postgres`, Playwright reused that server
(`reuseExistingServer`) and both specs passed: golden path 2.5 s, resilience 5.1 s,
`2 passed (10.3 s)`. The run left 10 message rows and 4 rooms in Postgres — the first time this
suite exercised the durable path. This is still not CI: CI has no datastores and no browser.

**Run it with no dev server already on 3001/5173.** `reuseExistingServer` attaches to whatever is
listening, including a real-provider stack with a live room store. On 2026-12-09 a run against such
a server failed ("[ja] Good morning" never appeared within 10 s) and the same suite passed in 11.7 s
as soon as Playwright booted its own `STORE=memory PROVIDER=fake` stack. Stop the dev servers first.

**Do not** add more e2e specs under time pressure. This one covers identity, the translation round
trip, original fidelity and history replay.

`e2e/resilience.spec.ts` covers the P5 exit gate's "3G throttling and one forced disconnect"
(added 2026-12-12): the reader's page is throttled to Slow 3G (400 ms RTT, 400 kbit/s) and still
receives the translated message; then the sender's context goes offline, sends, shows the queued
bubble, and on reconnect the message flushes exactly once — one bubble on the reader, waiting label
gone on the sender. Measured: `npm run test:e2e` → 2 passed in 11.0 s (golden path 2.2 s,
resilience 4.4 s).

Playwright's offline emulation leaves `navigator.onLine` true, so the app shows its "Reconnecting…"
banner rather than the offline copy in that half; the queue path is the same. Still not covered by
automation: delivery latency numbers (NFR-01/05) and a provider outage — steps 6 and 10 of the
manual script below do.

---

## 5. Load smoke test (P5)

`apps/server/scripts/load-smoke.ts`, run with `npm --prefix apps/server run load:smoke`:
50 sockets in **one** room, `message:send` at 10 msg/s for 20 s, fake provider, every send
acknowledged. Knobs: `SOCKETS`, `RATE`, `SECONDS`, `P95_LIMIT_MS` (default 900).

The shipped limits (10 connects and 10 guest sign-ups per minute per IP) would correctly refuse this
from one machine, so the harness boots the app in-process with the real limiter configured to
never bite. It measures the send → ack pipeline, not the limiter, and the generator shares the event
loop with the server, so the latency is optimistic: a regression guard, not a capacity number.

**Measured 2026-12-12** (`SOCKETS=50 RATE=10 SECONDS=20`): 200/200 acks, p50 3.9 ms, p95 7.1 ms,
p99 9.3 ms, max 9.4 ms, 0 errors, RSS 113 → 84 MB — inside the 900 ms gate.

Record and compare to the targets:

| Metric | Target | Where measured |
|--------|--------|----------------|
| Send p50 / p95 | ≤ 250 / ≤ 900 ms | ack round trip in `load-smoke` (not client render) |
| RSS at 50 sockets | < 150 MB total | `load-smoke` report (printed, not gated) |
| Failed sends | 0 | ack errors in `load-smoke` (gated) |
| Event-loop lag p95 | < 50 ms | **not measured** |
| Duplicate broadcasts | 0 | covered by the socket tests, not by the smoke run |

### 5.1 Durable-path run (Postgres + Redis)

**Measured 2026-12-12**, PostgreSQL 16.4 + Redis 5.0.14.1 on 127.0.0.1, `STORE=postgres`,
`PROVIDER=fake`, every migration applied by `prisma migrate deploy`:

| Run | Result |
|-----|--------|
| fresh (`verify:durable`) | `seq` 1 → 2 → 3; `[ja] durable hello`, then `[ja] durable hello v2` after the edit; `editedAt` set; the deleted message's `seq` 2 never reused; sign-up → recovery with the lowercase, dash-free code → sign-in all passed |
| after a server restart (`RESUME_CODE=…`) | the edited message and the last one came back, the deleted one stayed gone, history max 3 → new `seq` 4 |
| after `FLUSHALL` on Redis | history max 4 → new `seq` 5, so `ensureSeq()` reseeded from Postgres `MAX(seq)` |
| Playwright, same server | `npm run test:e2e` → 2 passed in 10.3 s (golden path + resilience) |

Rows read back with `psql`: `messages` held `seq` 1 (edited), 3, 4, 5 and no 2; 4 translation rows;
5 users, one with a recovery hash; 3 sessions.

**Not verified:** the production-style TLS URLs (`sslmode=require`, `rediss://`), a real provider,
and the two-node Redis adapter (3.1). The datastores came from zip archives, not `docker compose`.
See [DevOps §3.2a](./09-DEVOPS.md) for the exact commands.

If p95 exceeds the target: measure before optimizing. The usual culprits, in order — synchronous
JSON of a large history payload, N+1 queries for member lists, and provider calls on the ack path.

---

## 6. Manual QA script (run before every demo)

**Setup:** `npm run demo` for a fresh database and a seeded room (or `STORE=memory` when Docker is
not available — then the seed script still works against the running API), two browsers (one normal,
one private), Wi-Fi throttled to "Fast 3G" for step 6.

| # | Step | Expected |
|---|------|----------|
| 1 | Open the app cold | Join screen in < 2 s, no console errors |
| 2 | Join as Mira (pt-BR) and create a room; note the code it shows | Room loads, history empty, member list shows Mira |
| 3 | Second browser: join as Kenji (ja) | Both see each other online within 2 s |
| 4 | Mira sends a PT sentence | Mira: instant bubble "sending" → "sent"; Kenji: JA within 2 s |
| 5 | Kenji toggles the original, then back | Exact PT text in place, then the translation returns |
| 6 | Throttle to 3G, Mira sends 3 messages | All arrive; p95 still acceptable to the eye (< 3 s) |
| 7 | Kill the network for 15 s, send 2 messages, restore | Queued messages flush in order, no duplicates |
| 8 | Close Kenji's tab mid-typing | "typing…" disappears within 3 s |
| 9 | Reopen Kenji | History identical, no duplicate bubbles |
| 10 | Revoke the provider key, send a message | Original arrives with an honest degraded state, no crash |
| 11 | Type 2 001 chars | Inline limit error, text preserved |
| 12 | Paste text containing `U+202E` | Renders safely, no reversed UI |
| 13 | Keyboard only: Tab to composer, type, Enter | Works; focus visible throughout |
| 14 | Send Arabic text | Bubble is RTL, layout intact |
| 15 | Check the browser console and server log | No errors, no message text in logs |

Any failure is a demo blocker unless explicitly accepted in the risk register.

---

## 7. Demo runbook (90 seconds)

1. **0:00** Two windows side by side, already joined, in different languages.
2. **0:10** Mira types in Portuguese. It appears in Japanese in the other window. Say: "one provider
   call, cached for every identical sentence after this."
3. **0:25** Show the original toggle on the Japanese side — "we never hide what was actually said."
4. **0:40** Open a third window in German, send the *same* Portuguese sentence from Mira again —
   second identical message costs nothing; call count on `/healthz` does not move.
5. **1:00** Kill the second window's network, send two messages, restore. Messages arrive in order.
6. **1:15** Revoke the key live (or set `PROVIDER=fake` to show the offline translator): the message still arrives, marked
   as untranslated. "The failure mode is honest."
7. **1:30** Show `/healthz`: budget consumed, cache state, providers. "It is built to be operated."

Rehearse this twice. The demo is a feature; it needs testing too.

---

## 8. Bug triage during the event

| Severity | Definition | Action |
|----------|-----------|--------|
| S1 | Data loss, auth bypass, key leak, demo cannot run | Stop feature work, fix now |
| S2 | Wrong language delivered, duplicate messages, budget not enforced | Fix before the next phase exit |
| S3 | Cosmetic, latency slightly over target, missing nice-to-have state | Log, fix only if time remains |
| S4 | Idea for Phase 6 | Add to the roadmap, do not build |

Reopening a "fixed" S1/S2 requires a regression test in the same PR that fixes it the second time.

---

## 9. CI pipeline

```yaml
# .github/workflows/ci.yml (shape)
jobs:
  verify:
    services: [postgres:16, redis:7]
    steps:
      - checkout
      - install (frozen lockfile)
      - typecheck
      - lint
      - test:unit
      - test:service        # migrations + DB/Redis, fake provider
      - build               # web bundle + server tsc
      - audit --omit=dev
```

Rules:

- CI must not use real provider keys. `PROVIDER=fake` is the default in the test environment.
- A red CI blocks merge. A flaky test is fixed or deleted within the same phase — not retried into
  greenness.
- Build artifacts are not committed.

---

## 10. Definition of "tested" for this project

A feature is tested when:

1. Its failure mode has a test (provider down, duplicate send, non-member, expired token).
2. The test fails if you break the feature — verify once by intentionally breaking it (a test that
   passes against a broken implementation is not a test).
3. It is covered at the cheapest layer that can catch the bug (schema → unit → service → e2e).
4. The manual QA script still passes, because automated tests do not see layout, focus, or RTL.
