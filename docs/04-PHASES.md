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
| 0.9 | Provider keys obtained: DeepL free + Google service account (whichever lands first) | — |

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
| 2.2 | `google.ts` fallback (lazy, disabled without credentials) | FR-27 |
| 2.3 | Language-code map in `packages/shared` (canonical ↔ DeepL `PT-BR` ↔ Google `pt`) | FR-30 |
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

- [ ] PT sender, JA reader: translated bubble; second identical message hits cache (fake-provider test)
- [ ] Two readers, same language ⇒ **one** provider call (FR-24)
- [x] Same language both sides ⇒ **zero** provider calls (FR-26)
- [ ] Revoke the key mid-session ⇒ messages still arrive, honestly degraded (FR-19)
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
- [ ] 20 s offline + 5 messages ⇒ all 5, in order, once (FR-33)
- [ ] Close a tab mid-typing ⇒ indicator gone within 3 s (FR-32)
- [ ] Pagination: no duplicates, no gaps
- [ ] Changing language re-renders new messages only (FR-03)
- [ ] Leaving stops all events for that room (FR-08)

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

- [ ] Authorization matrix passes, automated
- [ ] 100 messages in 10 s ⇒ rate limited with a clear code, no provider bill
- [ ] Payload > 32 KB rejected at the transport
- [ ] `grep -ri "deepl\|api_key\|secret" apps/web/dist` ⇒ clean
- [ ] Foreign `Origin` handshake rejected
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

- [x] Golden path passes twice from a cold start — done 2026-12-09 on the `memory` store (three consecutive green runs). The **Postgres** variant is still unverified: this machine has no Docker
- [ ] Demo survives 3G throttling and one forced disconnect
- [ ] 50-socket smoke: p95 ≤ 900 ms (NFR-01), memory stable
- [ ] A newcomer joins and sends without instructions
- [ ] Every Must requirement has a demonstrated acceptance criterion

---

## 8. Phase 6 — Post-hackathon roadmap

| # | Item | Why | Cost |
|---|------|-----|------|
| 6.1 | Streaming/partial translation per sentence | Perceived latency on long messages | M |
| 6.2 | Room glossary (names, product terms) | The #1 quality complaint after speed | M |
| 6.3 | Durable accounts, session revocation, recovery ✅ (`POST /api/auth/sign-up`, `/sign-in`, `/claim`, `/sign-out`, `/recover`; `users.handle`/`passphrase_hash`/`recovery_code_hash` + `sessions` row checked on every verify, `sid` JWT 7 days; rooms come back on sign-in; sign-in panel with auto-open of the newest room; "Keep this room" claims the guest's current room; a one-time recovery code resets the passphrase and revokes every session — 2026-12-09/10). Gaps: no magic link, no per-session revoke, no rate limit specific to `/recover` | Durable identity, honest budgets | M |
| 6.4 | Edit/delete with re-translation fan-out ✅ (`message:delete` → `message:deleted`, and `message:edit` → `message:edited` + a fresh fan-out; author-only, `seq` never changes, migration `0004_message_edit` adds `messages.edited_at`; inline edit box and two-click delete on your own bubble — 2026-12-09). Gaps: no edit history, and the source language follows the editor's profile, not detection | Table stakes for chat | M |
| 6.5 | Moderation: room limits, report, mute | Public communities (persona P3) | L |
| 6.6 | Per-room provider + "this is wrong" feedback | Trust loop | L |
| 6.7 | Read receipts ✅ and unread counts ✅ (`room:read`, `lastReadSeq`, `GET /api/me` `unreadCount`, "Seen by N", room-list badge — 2026-12-09). Caveat: a guest session cannot return to old rooms, so the badge needed 6.3, which shipped: an account comes back to its rooms | Team UX | S |
| 6.8 | Self-hosted MT (NLLB/Marian) | The E2E conflict disappears | XL |
| 6.9 | Read replicas, archival | Scale past a hackathon | L |
| 6.10 | React Native shell on shared schemas | Global communities are mobile-first | L |
| 6.11 | Interface translation ✅ for `en`, `pt-BR`, `ja` (2026-12-10): the UI follows the reader's language through `useStrings()`, falls back to the browser language, then to English; `<html lang>` follows. Gaps: the other 13 languages read English, no manual override, no RTL catalog | The product promises language switching; and English-only UI undercuts it | M |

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
| P0 | Google provider, CI | Contract freeze, env validation |
| P1 | Room-list UI | Idempotency, socket auth |
| P2 | Google fallback, code preservation (FR-29) | Cache, budget, degraded delivery |
| P3 | Typing, view-once switch | Backfill, dedupe, presence TTL |
| P4 | Audit depth | Rate limits, authz matrix, secret sweep |
| P5 | RTL check, load-test scale | Keyboard path, demo script, honest states |
