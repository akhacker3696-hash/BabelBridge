# 04 — Phases

**Model:** 6 phases over a 36-hour hackathon, then a post-hackathon track. Each phase is a
**demoable increment** with an **exit gate**. A phase is done when every exit criterion is true, not
when the code "mostly works".

Timeboxes are targets. If a phase overruns by > 40 %, cut scope from Should/Could — never quality
from Must — and record the cut in [11](./11-RISK-AND-DECISIONS.md).

---

## 1. Overview

| Phase | Name | Timebox | Cumulative | Demo at exit |
|-------|------|---------|-----------|--------------|
| P0 | Foundation & contract freeze | 2 h | 2 h | `/healthz` green; stack up in one command |
| P1 | Walking skeleton | 4 h | 6 h | Two browsers chat in one room; survives reload |
| P2 | Translation pipeline | 6 h | 12 h | PT → JA translated in the browser, cached, budgeted |
| P3 | Rooms, presence, history, resilience | 5 h | 17 h | Multi-room, online list, backfill after disconnect |
| P4 | Security & hardening | 5 h | 22 h | Security checklist signed; abuse rejected |
| P5 | Polish, a11y, demo | 5 h | 27 h | Demo runs twice, offline-tolerant |
| P6 | Post-hackathon | — | — | Roadmap below |

Slack: 9 h of 36 is deliberately unallocated (setup friction, provider approval, sleep, one bad bug).
Do not fill it in advance.

---

## 2. Phase 0 — Foundation & contract freeze (2 h)

**Goal:** nobody is blocked by a missing skeleton, and both halves agree on the wire before either is
written.

| # | Task | Req |
|---|------|-----|
| 0.1 | Monorepo (`apps/web`, `apps/server`, `packages/shared`), TS project refs, ESLint + Prettier, path aliases | NFR-14 |
| 0.2 | `docker-compose.yml`: Postgres 16 + Redis 7, volumes, healthchecks | — |
| 0.3 | `src/config.ts`: Zod-validated env, fail-fast, typed export | — |
| 0.4 | `packages/shared`: `SendMessageSchema`, `JoinRoomSchema`, `ErrorCode` union, language table | G1 |
| 0.5 | `GET /healthz` + `/readyz`, with DB / Redis / provider reachability separated | NFR-10 |
| 0.6 | Structured logger + `withTiming` + request-id middleware | — |
| 0.7 | **Freeze** [06-API-CONTRACT](./06-API-CONTRACT.md); later changes are versioned PRs | — |
| 0.8 | CI: typecheck, lint, unit tests on push | — |
| 0.9 | Provider key obtained: DeepL free (the only real translator; Google was dropped 2026-12-16) | — |

**Exit gate**

```bash
docker compose up -d && npm run dev
curl -s localhost:3001/healthz | jq   # {"status":"ok","db":"ok","redis":"ok","providers":{...}}
npm run typecheck && npm run lint
```

- [ ] Fresh clone reaches green health in ≤ 10 min following only the README
- [ ] `packages/shared` is imported by **both** apps
- [ ] Missing `DATABASE_URL` fails at boot with a clear message, not a runtime 500
- [ ] Contract frozen; frontend codes against it without asking the backend anything

**Trap:** building UI before the contract exists. It always yields two incompatible shapes and a
rewrite at P3.

---

## 3. Phase 1 — Walking skeleton (4 h)

**Goal:** the hardest plumbing (persistence + realtime + auth) works end-to-end with **no translation
at all**. If translation breaks later, we still have a chat app.

| # | Task | Req |
|---|------|-----|
| 1.1 | Guest auth `POST /api/auth/guest` → JWT; socket `auth.token` middleware | FR-01, FR-02 |
| 1.2 | `POST /api/rooms` (code gen), `POST /api/rooms/:code/join`, `GET /api/rooms/:id` | FR-05, FR-06, FR-11 |
| 1.3 | Prisma schema + migration: `users`, `rooms`, `room_members`, `messages` | FR-14 |
| 1.4 | `message:send`: validate → idempotency → `seq` → persist → ack → broadcast | FR-12, FR-14, FR-15 |
| 1.5 | `room:join` with `sinceSeq`; last-50 history | FR-09 |
| 1.6 | Chat UI: join, room, composer, list, optimistic bubble | FR-12 |
| 1.7 | `clientId` reconciliation, no duplicate bubbles on reconnect | FR-15, FR-34 |

**Exit gate**

- [ ] Two profiles exchange 10 messages; identical order after reload in both
- [ ] Same `clientId` twice ⇒ one row, one broadcast (unit test **and** a manual retry)
- [ ] Non-member token reading the room via REST ⇒ 403
- [ ] `npm run test:unit` covers message service + schemas
- [ ] 10 s network pause loses nothing

**Deliberately absent:** translations, presence, typing, multi-room UI, Redis adapter. But the adapter
must already sit behind an interface so P3 is a switch, not a rewrite.

---

## 4. Phase 2 — Translation pipeline (6 h)

**Goal:** the product exists. Portuguese in, Japanese out.

| # | Task | Req |
|---|------|-----|
| 2.1 | `TranslationProvider` + `deepl.ts` (host from key suffix, `/v2/translate`, `/v2/usage`) | FR-23, FR-27 |
| 2.2 | ~~`google.ts` fallback~~ — dropped 2026-12-16: DeepL is the only translator (ADR-020) | FR-27 |
| 2.3 | Language-code map in `packages/shared` (canonical ↔ DeepL `PT-BR`) | FR-30 |
| 2.4 | `TranslationService`: same-lang short-circuit, cache, normalize, breaker, timing | FR-24…28 |
| 2.5 | Redis `tr:v1:*`, 30-day TTL, no negative caching | FR-25 |
| 2.6 | Fan-out: unique online targets, `MAX_FANOUT_LANGS = 5` | FR-24 |
| 2.7 | `message:new` (original) + `message:translated`; client renders own language | FR-16 |
| 2.8 | Original toggle + "translated from X" label | FR-17, FR-18 |
| 2.9 | Budget service + `usage:warning` + degrade at cap | FR-28 |
| 2.10 | Failure ⇒ deliver original with `status: "failed"` + background retry | FR-19 |

Note: with no presence layer yet, 2.6 selects fan-out targets from room **membership**. Presence (3.2)
will only narrow that set, so no fan-out code changes when it lands — the target list is computed in
one pure function.

**Exit gate**

- [x] PT sender, JA reader: translated bubble; second identical message hits cache (fake-provider test) — 2026-12-16: `test/realtime.test.ts` "emits message:translated after the ack, in the reader language only" (Mira pt-BR sends, Kenji ja gets `[ja] <text>` in the bubble and in history); `test/translation.test.ts` "serves an identical (provider, src, tgt, text) without a second call"
- [x] Two readers, same language ⇒ **one** provider call (FR-24) — 2026-12-16: `test/translation.test.ts` "calls the provider once per distinct reader language, not per member" and "never exceeds MAX_FANOUT_LANGS provider calls"
- [x] Same language both sides ⇒ **zero** provider calls (FR-26)
- [x] Revoke the key mid-session ⇒ messages still arrive, honestly degraded (FR-19) — 2026-12-16 by simulated provider failure: `test/translation.test.ts` failure handling, `test/translation-retry.test.ts` "delivers the original as failed, then the recovered translation, with one message row", `test/breaker.test.ts` opens after consecutive failures and stops calling. No real DeepL key was revoked
- [x] Budget at 100 % ⇒ no calls, notice shown, app usable (FR-28)
- [ ] `translation_ms` p95 logged for cached vs uncached

**Trap:** blocking the ack on translation. The room must never wait on DeepL.

---

## 5. Phase 3 — Rooms, presence, history, resilience (5 h)

**Goal:** behaves like a product, not a demo.

| # | Task | Req |
|---|------|-----|
| 3.1 | Redis adapter (pub/sub pair) + 2-node run (`docker compose --scale`) | NFR-04 |
| 3.2 | Presence with TTL + visibility-aware heartbeat | FR-31 |
| 3.3 | Typing indicators with 3 s TTL | FR-32 |
| 3.4 | Backfill `sinceSeq` + dedupe by `messageId`; `seq < cursor` pagination | FR-33, FR-09 |
| 3.5 | Offline queue, backoff, failed state, manual retry | FR-34, FR-35 |
| 3.6 | Room list / switch, leave, member snapshot | FR-07, FR-08 |
| 3.7 | Join-code regenerate (owner) | FR-10 |
| 3.8 | Profile edit (name, language) without rejoin | FR-03 |
| 3.9 | Per-message view-once language switch | FR-20 |
| 3.10 | Lazy translation of visible history on join with a new language | FR-25 |

**Exit gate**

- [ ] 2 nodes behind round-robin: one message, one broadcast, no duplicates (NFR-04)
- [x] 20 s offline + 5 messages ⇒ all 5, in order, once (FR-33) — 2026-12-16: `test/realtime.test.ts` "returns exactly the messages missed while offline, once, in order" (disconnect, 3 messages, rejoin with cursor); `test/messages.test.ts` backfill with `sinceSeq`; `e2e/resilience.spec.ts` offline bubble flushes once on reconnect. The socket test sends 3 messages, not 5, and no literal 20 s wait
- [x] Close a tab mid-typing ⇒ indicator gone within 3 s (FR-32) — 2026-12-16: `test/realtime.test.ts` "clears the typing indicator when the typist disconnects" (emitted on disconnect immediately); server test, a real browser tab close is not timed
- [x] Pagination: no duplicates, no gaps — 2026-12-16: `test/messages.test.ts` "paginates backwards without gaps or duplicates" (12 messages, pages 5/5/2) and "returns only messages newer than sinceSeq"
- [ ] Changing language re-renders new messages only (FR-03)
- [x] Leaving stops all events for that room (FR-08) — 2026-12-16: `test/realtime.test.ts` "stops message, presence and typing events for a member who left over REST"; `test/authorization-matrix.test.ts` "stops delivery and sending after the user leaves over REST"

---

## 6. Phase 4 — Security & hardening (5 h)

**Goal:** nobody can spend the credit, read a private room, or break the demo with a payload.
Work [05-SECURITY §9](./05-SECURITY.md) as a checklist, not as a reading exercise.

| # | Task | Req |
|---|------|-----|
| 4.1 | Zod on every socket event + REST body; size caps before parse | SEC |
| 4.2 | Rate limits: connect/IP, send/user, join/IP, room-create | T-08…T-10 |
| 4.3 | CORS allowlist + CSP + security headers | T-11 |
| 4.4 | Authorization matrix tests (member / non-member / no token / expired) | T-02, C-24 |
| 4.5 | Log redaction sweep + grep the bundle for secrets | G9 |
| 4.6 | Unicode/bidi control policy + text rendering | T-07 |
| 4.7 | Graceful shutdown, breaker tuning, timeout verification | NFR-11 |
| 4.8 | Dependency audit + pin review | T-14 |
| 4.9 | Redis/Postgres exposure hardening | T-13 |

**Exit gate**

- [x] Authorization matrix passes, automated — 2026-12-16: `test/authorization-matrix.test.ts` (REST and socket principals: no token, expired token, non-member, membership revoked); runs in `npm run test:unit`
- [x] 100 messages in 10 s ⇒ rate limited with a clear code, no provider bill — 2026-12-16: the send limit is stricter (10 per 10 s, `DEFAULT_RATE_LIMITS`); T-SEC-02 uses 11 sends in 10 s ⇒ `RATE_LIMITED` with `retryAfterMs`, and `test/rate-limit.test.ts` proves the refused send never reaches the store, so it makes no provider call
- [x] Payload > 32 KB rejected at the transport — 2026-12-16: `test/realtime.test.ts` "drops the connection on a frame over 32 KB without running a handler"
- [x] `grep -ri "deepl\|api_key\|secret" apps/web/dist` ⇒ clean — 2026-12-17: `npm run build` exit 0; the real DeepL key value is absent, uppercase `DEEPL` count 0, no key pattern; the only `secret` matches are React's `__SECRET_INTERNALS_DO_NOT_USE_OR_…` and the Spanish UI word "secreta" (passphrase); lowercase `deepl` appears only in the language table/translator labels
- [x] Foreign `Origin` handshake rejected — 2026-12-16: `test/realtime.test.ts` "rejects a socket handshake from a foreign Origin"; fixed in `apps/server/src/realtime/server.ts` with `allowRequest` against the origin allowlist (the `cors` option only guarded polling)
- [ ] Security checklist fully checked, dated, signed

---

## 7. Phase 5 — Polish, accessibility, demo (5 h)

| # | Task | Req |
|---|------|-----|
| 5.1 | All UI strings in a catalog; no literals in JSX | NFR-08 |
| 5.2 | Keyboard path join → type → send → read, visible focus | NFR-07 |
| 5.3 | `aria-live="polite"` for incoming; `dir="auto"` per bubble | NFR-07, NFR-09 |
| 5.4 | Contrast pass; RTL visual check with Arabic | NFR-07 |
| 5.5 | Empty/loading/offline/degraded states styled | FR-35 |
| 5.6 | Load smoke: 50 sockets, 10 msg/s, record p95 | NFR-03 |
| 5.7 | Playwright golden path (two contexts, two languages) | — |
| 5.8 | Demo + reset scripts (fresh DB, seeded room, 3 languages) | — |
| 5.9 | README/docs final pass match the code | — |

**Exit gate**

- [x] Golden path passes twice from a cold start — done 2026-12-09 on the `memory` store (three consecutive green runs), and 2026-12-12 on a real PostgreSQL 16.4 + Redis (`STORE=postgres`, golden path plus the resilience spec: `2 passed in 10.3 s`)
- [x] Demo survives 3G throttling and one forced disconnect — `e2e/resilience.spec.ts`, 2026-12-12: Slow 3G (400 ms RTT, 400 kbit/s) still delivers the translated message; an offline sender's bubble waits and flushes exactly once on reconnect
- [x] 50-socket smoke: p95 ≤ 900 ms (NFR-01), memory stable — 2026-12-12: 200/200 acks, p50 3.9 ms, p95 7.1 ms, p99 9.3 ms, 0 errors, RSS 113 → 84 MB
- [ ] A newcomer joins and sends without instructions
- [ ] Every Must requirement has a demonstrated acceptance criterion

---

## 8. Phase 6 — Post-hackathon roadmap

| # | Item | Why | Cost |
|---|------|-----|------|
| 6.1 | Streaming/partial translation per sentence ✅ a message of 240+ characters is split into at most 4 sentence groups (`translation/sentences.ts`), translated in order, and each finished group is broadcast as `message:partial` with the text so far; `message:translated` still ends with the whole text, and the history row is the whole message; a language that fails drops the partial in the client store and shows the original as unavailable — 2026-12-13. Trade: a long message costs one provider call per group, bounded at 4 | Perceived latency on long messages | M |
| 6.2 | Room glossary (names, product terms) ✅ terms are stored per room (`room_glossary_terms`, migration `0007_room_glossary`), the owner replaces the whole list (`PUT /api/rooms/:id/glossary`) and any member reads it (`GET`); translation masks them like code, so every provider leaves them as written, and the cache key covers the list — 2026-12-12 | The #1 quality complaint after speed | M |
| 6.3 | Durable accounts, session revocation, recovery ✅ (`POST /api/auth/sign-up`, `/sign-in`, `/claim`, `/sign-out`, `/recover`; `users.handle`/`passphrase_hash`/`recovery_code_hash` + `sessions` row checked on every verify, `sid` JWT 7 days; rooms come back on sign-in; sign-in panel with auto-open of the newest room; "Keep this room" claims the guest's current room; a one-time recovery code resets the passphrase and revokes every session — 2026-12-09/10; **per-device sign-out** ✅ `GET /api/me/sessions` + `POST /api/me/sessions/:sid/revoke`, listed in the profile panel with the current device marked — 2026-12-12). Gaps: no magic link | Durable identity, honest budgets | M |
| 6.4 | Edit/delete with re-translation fan-out ✅ (`message:delete` → `message:deleted`, and `message:edit` → `message:edited` + a fresh fan-out; author-only, `seq` never changes, migration `0004_message_edit` adds `messages.edited_at`; inline edit box and two-click delete on your own bubble — 2026-12-09; **edit history** ✅ every replaced version lands in `message_edits` in the same transaction, and any member can read it from the bubble's **Edited** button (`GET /api/rooms/:id/messages/:messageId/edits`, migration `0006_message_edits`) — 2026-12-12). **Source language ✅ 2026-12-15:** a message stores the sender's language at send (`detectedSourceLang`), and an edit re-translates from that stored language, not the editor's current profile. Edits are still not detected: an edit written in another language keeps the message's source language | Table stakes for chat | M |
| 6.5 | Moderation: room limits ✅, report ✅, mute ✅ (`MAX_ROOM_MEMBERS` 50 with `ROOM_FULL` on a new join; `room_members.muted_at` + `PUT /api/rooms/:id/members/:userId/mute`, enforced on send and edit with `MUTED`; `message_reports` + `POST /api/rooms/:id/messages/:messageId/report` and the owner's `GET /api/rooms/:id/reports`; owner **Moderation** panel and a two-step **Report** on every message that is not yours — migration `0008_moderation` — 2026-12-13) | Public communities (persona P3) | L |
| 6.6 | "This is wrong" feedback ✅ a reader can press **This is wrong** on a translation they read (`POST /api/rooms/:id/messages/:messageId/translation-report`, one row per reader, language and message); the owner reads both the original and the translated text in the **Translation** panel (`GET /api/rooms/:id/translation-reports`). The per-room provider setting and its API (`GET|PUT /api/rooms/:id/settings`, migration `0009_room_provider_and_feedback`) stay, limited to `default` and `deepl`; the translator picker was removed from the panel on 2026-12-16 (ADR-020). 2026-12-13 | Trust loop | L |
| 6.7 | Read receipts ✅ and unread counts ✅ (`room:read`, `lastReadSeq`, `GET /api/me` `unreadCount`, "Seen by N", room-list badge — 2026-12-09). Caveat: a guest session cannot return to old rooms, so the badge needed 6.3, which shipped: an account comes back to its rooms | Team UX | S |
| 6.8 | Self-hosted MT (NLLB/Marian) ✗ **dropped 2026-12-16**: the adapter shipped 2026-12-15 and was removed on 2026-12-16 when DeepL became the only translator (ADR-020); `PROVIDER` accepts `deepl` or `fake` only | The E2E conflict disappears | XL |
| 6.9 | Read replicas, archival ◐ **archival shipped 2026-12-13**: `services/retention.ts` deletes messages past `MESSAGE_RETENTION_DAYS` in batches of 5 000 (translations, edits, reports and translation flags cascade), archives rooms with no messages after 7 days, deletes rooms archived 30 days ago with their memberships and history, and removes idle guests who never wrote after 30 days; one pass logs counts only. `jobs/retention-job.ts` runs it at boot and then every 24 h when `ENABLE_RETENTION_JOB=true`, and shutdown stops the timer before the store closes. **Read replicas are not done**: they need a hosted primary/replica pair and a read-routing decision, so every query still uses one connection | Scale past a hackathon | L |
| 6.10 | React Native shell on shared schemas | Global communities are mobile-first | L |
| 6.11 | Interface translation ✅ for all 30 languages (three on 2026-12-10, four on 2026-12-14, the other 23 on 2026-12-14): the UI follows the reader's language through `useStrings()`, falls back to the browser language, then to English; `<html lang>` and `<html dir>` follow, so Arabic and Hebrew interfaces read right-to-left. A manual **Interface language** select (join card + room header, stored per device as `bb.uiLang`, "Match my language" as the default) shipped 2026-12-12. `test/ui-catalogs.test.ts` (T-I18N-01) reads the language list from the shared table and checks one file and one import per language, then compares each catalog with `en.json`: same keys, no empty value, same `{placeholders}`. **RTL ✅ 2026-12-15:** every web component uses direction-aware utilities (`ps`/`pe`, `start`/`end`) instead of physical left/right ones, and the speech-bubble tail follows the interface direction (chosen in `MessageList.tsx`, because the bubble is `dir="auto"`); `test/rtl-layout.test.ts` (T-I18N-02) fails on any physical left/right utility. Checked in a browser with `ar` and `he`: header, join-code and profile pills, presence chips, room menu, profile panel and both bubble sides mirror. Gap: the 30 catalogs are written by hand and no native speaker has reviewed them | The product promises language switching; and English-only UI undercuts it | M |

---

## 9. Dependency graph

```mermaid
graph LR
    P0[P0 Foundation] --> P1[P1 Skeleton]
    P1 --> P2[P2 Translation]
    P1 --> P3[P3 Rooms/Realtime]
    P2 --> P4[P4 Security]
    P3 --> P4
    P4 --> P5[P5 Polish/Demo]
    P5 --> P6[P6 Roadmap]
```

- P2 and P3 can be split between two people after P1; both need only P1's message service and events.
- P4 must not start before P2 and P3 land, or the threat model validates the wrong system.
- If time runs out: **P4 > P5**. A secure ugly demo wins; a beautiful leaking one loses.

---

## 10. What "cut" means

| Short on time in | Cut first | Never cut |
|------------------|-----------|-----------|
| P0 | CI | Contract freeze, env validation |
| P1 | Room-list UI | Idempotency, socket auth |
| P2 | Code preservation (FR-29); no fallback provider (DeepL only, ADR-020) | Cache, budget, degraded delivery |
| P3 | Typing, view-once switch | Backfill, dedupe, presence TTL |
| P4 | Audit depth | Rate limits, authz matrix, secret sweep |
| P5 | RTL check, load-test scale | Keyboard path, demo script, honest states |
