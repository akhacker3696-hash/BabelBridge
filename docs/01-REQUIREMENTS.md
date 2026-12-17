# 01 — Product Requirements

**Owner:** Product/Lead · **Status:** Frozen for P0–P5 · **Last review:** 2026-11-30

Requirement IDs are permanent. Do not renumber; mark superseded requirements `~~struck~~ (superseded by X)`.
Every requirement has a priority and an acceptance criterion that a command or a click can verify.

Priority scale (MoSCoW):
**M** must ship for the demo · **S** should ship if the phase is on schedule · **C** could ship ·
**W** will not ship in this cycle.

---

## 1. Problem statement

International teams and online communities default to English because switching languages per
message is expensive. The cost is not the translation itself — it is the copy, paste, tab switch,
and the social friction of "sorry, can you repeat that in English?".

Messages arrive in the reader's language only if the reader manually translates them; the sender
has no idea which of their messages were understood.

**We are building the smallest product where the language boundary is invisible.**

---

## 2. Goals and success signals

| Goal | Signal | Target |
|------|--------|--------|
| Invisible language boundary | % of delivered messages read without any manual translate action | ≥ 95% |
| Instant | Sender-press → reader-render, p95 | ≤ 900 ms in-region |
| Trustworthy | % of translated messages where the reader opened the original at least once, on a session where they doubted a phrase | measurable, no target (diagnostic) |
| Robust | Messages lost when one client disconnects mid-conversation | 0 |

Hackathon judging is a secondary signal: the demo must be watchable in 90 seconds, offline-tolerant,
and survive a projector with 20 % packet loss. See [08-TESTING §7](./08-TESTING.md).

---

## 3. Personas

| ID | Persona | Context | Primary need | Frustration |
|----|---------|---------|--------------|-------------|
| P1 | **Mira**, frontend dev, Lisbon | In a 5-person team across PT/DE/JA | Read team chat in Portuguese without switching apps | Machine translation that mangles code and names |
| P2 | **Kenji**, backend dev, Osaka | Writes in Japanese, reads English slowly | Be understood without writing English | Losing nuance; not knowing if he was understood |
| P3 | **Ana**, community moderator, São Paulo | Moderates a public room | See everything, act fast | Abuse and spam; nobody reading the rules |
| P4 | **Dev**, hackathon judge | Evaluates in 5 minutes | Understand what makes this hard | A demo that hides the interesting part |

P1 and P2 are the design drivers. Every UI decision must be checked against "would Mira paste
into Google Translate instead?".

---

## 4. Jobs to be done

1. *When I join a conversation in a language I don't speak, I want to read it in mine, so I can participate without asking for English.*
2. *When I write in my language, I want it to arrive naturally in theirs, so I stop self-censoring.*
3. *When a translation looks wrong, I want to see what was actually said, so I can trust the system.*
4. *When my connection drops in a lift, I want my message to still arrive, so I don't have to retype it.*
5. *When I run a room, I want to stop cost blowups and abuse, so the room survives.*

---

## 5. Functional requirements

### 5.1 Identity & session

| ID | Requirement | Pri | Acceptance criterion |
|----|-------------|-----|----------------------|
| FR-01 | A visitor can enter with a display name, a preferred language, and a room code — no password | M | From cold load to first message in a room ≤ 20 s, 3 inputs max |
| FR-02 | Session is a signed JWT with a 24 h expiry; expiry triggers a re-join flow that restores the display name | M | `exp` in the past ⇒ socket disconnects with `AUTH_EXPIRED`; UI offers one-click rejoin |
| FR-03 | A user can change their display name and preferred language without losing room membership | S | Change applies to the next message and to the next rendered translation; history does not re-render |
| FR-04 | Optional: email magic-link account that keeps the same user row | C | Same `userId` before and after linking |

### 5.2 Rooms

| ID | Requirement | Pri | Acceptance criterion |
|----|-------------|-----|----------------------|
| FR-05 | A user can create a room; the server returns a short, unguessable join code | M | Code is ≥ 8 chars from a 32-char unambiguous alphabet; `crypto.randomBytes`-backed |
| FR-06 | A user can join by code; unknown code returns an error distinguishable from "rate limited" | M | `ROOM_NOT_FOUND` vs `RATE_LIMITED`, both with human copy |
| FR-07 | A room has a name, an owner, a default language, and a member list | M | Member list is immutable snapshot + presence overlay |
| FR-08 | A user can leave a room; membership is removed, sockets leave `room:<id>` | M | No further `message:new` for that room after leave ack |
| FR-09 | A room shows the last 50 messages on join, paginated backwards | M | Scroll-up loads 50 more, no duplicates, stable ordering by `seq` |
| FR-10 | Owner can regenerate the join code; old code stops working immediately | S | Join with old code ⇒ `ROOM_NOT_FOUND` |
| FR-11 | Rooms are private: non-members cannot read or write, even with a valid token | M | Direct REST fetch by a non-member ⇒ `403 FORBIDDEN` |

### 5.3 Messaging

| ID | Requirement | Pri | Acceptance criterion |
|----|-------------|-----|----------------------|
| FR-12 | Send a text message to the current room; it appears instantly as *sending*, then *sent* | M | Optimistic bubble < 50 ms after Enter; reconciled by `clientId` |
| FR-13 | Message limits: 1–2000 chars, no NUL/control chars except `\n` and `\t` | M | 2001 chars ⇒ `MESSAGE_TOO_LONG`, input stays intact |
| FR-14 | Every message is stored once (original) with a monotonic per-room `seq` | M | Reload restores identical order for all clients in a room |
| FR-15 | Duplicate send with the same `clientId` within 24 h returns the stored message, does not re-translate or duplicate | M | Same `clientId` twice ⇒ one row, one broadcast, same `messageId` |
| FR-16 | The reader sees the message in their `preferredLanguage` with no action | M | Sender PT, reader JA ⇒ JA text in the bubble within the latency budget |
| FR-17 | The reader can expand the original; the original is always shown verbatim, never re-translated | M | Toggle reveals sender's text; copy button copies the original |
| FR-18 | A message shows its detected source language and, on mismatch, "translated from X" | M | Detected language from provider is displayed when it differs from room default |
| FR-19 | A failed translation still delivers the original, visibly marked, and retries in the background | M | Kill the provider key ⇒ message arrives with `translation.status = "failed"`; retry succeeds without duplicates |
| FR-20 | A user can request a different target language for one message only (view-once) | S | Switching to EN affects that message until re-render; does not change the profile |
| FR-21 | Editing and deleting a message are out of scope for this cycle | W | — |
| FR-22 | Attachments, voice, images are out of scope | W | — |

### 5.4 Translation

| ID | Requirement | Pri | Acceptance criterion |
|----|-------------|-----|----------------------|
| FR-23 | Translation happens server-side only; no provider key ever reaches the browser | M | `grep -r "DEEPL" apps/web/dist` ⇒ no matches |
| FR-24 | Translate once per distinct target language in the fan-out set, not once per user | M | 6 members, 3 languages ⇒ ≤ 3 outbound provider calls for one message |
| FR-25 | Identical `(provider, src, tgt, text)` served from Redis without a provider call | M | Second identical message ⇒ provider call count unchanged |
| FR-26 | Source language is auto-detected; if `src === tgt`, the original is delivered with `translation.status = "same"` | M | Sender and reader both `en` ⇒ zero provider calls |
| FR-27 | Provider timeout 2.5 s, one retry on 429/5xx with jitter, then degraded delivery (DeepL is the only real translator, 2026-12-16) | M | Forced 500 ⇒ original delivered with `translation.status = "failed"` and a background retry; `provider` records which answered |
| FR-28 | A per-user monthly character budget and a global daily budget are enforced; at 100% delivery degrades to original + notice | M | Exhausting budget ⇒ `BUDGET_EXHAUSTED` notice once per user per hour, no provider calls |
| FR-29 | Code blocks, URLs, @mentions and numbers are preserved, not translated where possible | S | `` `npm run dev` `` survives translation unchanged |
| FR-30 | Supported language list is served by the server and rendered from one source of truth | M | Adding a language is a single-file change in `packages/shared` |

### 5.5 Presence & realtime UX

| ID | Requirement | Pri | Acceptance criterion |
|----|-------------|-----|----------------------|
| FR-31 | Show who is online in the room | M | Join/leave updates every member within 2 s |
| FR-32 | Show "Kenji is typing…" while a user composes, cleared after 3 s of inactivity or on send | S | No stuck typing indicator after a hard disconnect (TTL expires) |
| FR-33 | Reconnect after network loss resumes the room and backfills missed messages since the last `seq` | M | 20 s offline, 5 messages sent ⇒ all 5 appear once, in order, after reconnect |
| FR-34 | Messages sent while offline are queued locally and flushed on reconnect, preserving order | M | Queued message keeps its optimistic state and gets a server `seq` on flush |
| FR-35 | The UI states plainly when it is offline, when it is retrying, and when a send failed permanently | M | Each state has distinct copy and a retry affordance where retry is possible |
| FR-39 | An author can edit their own message; the new text replaces the old one for every member, and translations are produced again for the new text | M | Two clients: the author edits, the other client's bubble shows the new text and its translation changes; the old translation is not served; another member's edit attempt is refused; `seq` and order do not change |
| FR-40 | A user who forgets the passphrase can get back into the account with a one-time recovery code, and chooses a new passphrase | M | Sign up: the code is shown once. Sign out, try the old passphrase (401), recover with the code and a new passphrase, then the old passphrase fails, the new one works, the old token is dead, and the same code fails a second time |
| FR-41 | The interface is shown in the reader's language: every language in `packages/shared/src/languages.ts` (30, from `en` and `pt-BR` to `zh-TW` and `vi`) has a full catalog, and the switch needs no reload | S | Join as `ja`, `pt-BR` and `de`: all three see a translated interface, and `<html lang>` and `dir` match (`ar` and `he` are right-to-left) |
| FR-38 | An author can delete their own message; it disappears for every member in real time, and other messages keep their `seq` and order | M | Two clients: the author deletes, the other client's bubble goes within a second; a rejoin does not replay it; another member's delete attempt is refused; the next message still gets a higher `seq` |
| FR-37 | A returning user signs in with a handle and passphrase and gets their rooms, history and read markers back; signing out revokes every session of that account | S | Sign up, leave, sign in fresh: the same room and its messages are there; the old token answers `SESSION_REVOKED` after sign-out; wrong passphrase and unknown handle both answer `AUTH_BAD_CREDENTIALS` |
| FR-42 | A signed-in user can see every live sign-in of their account and end one device without ending the others | S | Two browsers sign in; the profile panel lists both and marks the current one; "Sign out" on the other kills that token (`SESSION_REVOKED`) while the caller stays signed in |
| FR-43 | Every replaced version of an edited message is kept, and any member can read the history | M | Edit one message twice: the history lists the first two texts oldest first, the current text is not in it, a non-member is refused, and deleting the message removes the history |
| FR-44 | A room keeps its own list of terms (names, product words) that no translation changes, and every member reads the same list | M | Set "Zephyr" as a term; a message with it arrives in other languages with the word unchanged; a member cannot edit the list, a stranger cannot read it |
| FR-45 | Any member can flag a message, and the owner reads every flag with the message and the reason | M | Two members flag a message: the owner's list shows both once each; flagging twice keeps one row; a non-owner cannot read the list; a deleted message removes its flags |
| FR-46 | The room owner can stop one member from sending, and that member can still read | M | An owner mutes one member: their send and edit get `MUTED`, their composer says they are muted, the member list shows the flag, and unmuting restores sending |
| FR-47 | A room holds at most 50 members, and an existing member can always open it again | S | Fill a room to 50 from the API: the 51st joiner gets `ROOM_FULL`, and a member who is already inside rejoins with no error |
| FR-48 | A long message shows its translation sentence by sentence, and the finished text is the same as a one-step translation | M | Send a 240+ character message to a Japanese reader: the translated text grows in order before the final event, the last event holds every sentence, and the stored history row is the whole message |
| FR-36 | A member's read position is stored per room and reported to the others; a message shows "Seen by N" once N other members have read past its `seq`; the room list shows an unread count per room | S | Two browsers: the sender sees "Seen by 1" after the reader opens the room; a stale tab cannot move the marker back; a rejoin keeps it; `GET /api/me` reports 2 unread, then 0 after a read |

---

## 6. Non-functional requirements

| ID | Requirement | Target | How verified |
|----|-------------|--------|--------------|
| NFR-01 | Message delivery p95 (sender press → reader render), same region | ≤ 900 ms | Instrumented timestamps, `delivery_latency_ms` histogram |
| NFR-02 | Server-side translation p95 | ≤ 600 ms in-region, cache hit ≤ 10 ms | Provider span timing |
| NFR-03 | Concurrent sockets per node | ≥ 500 without p95 degradation > 20 % | `apps/server/scripts/load-smoke.ts`: 50 sockets on loopback with an in-process generator — a regression guard, not a capacity proof |
| NFR-04 | Two Node instances + Redis adapter behave as one | No duplicate or missing broadcasts | Deterministic 2-instance test |
| NFR-05 | Cold reload restores the last 50 messages | ≤ 1.5 s on a 3G-fast profile | Not timed. A reload ends the session (L-10); rejoining replays the history, which the Playwright spec asserts without measuring |
| NFR-06 | Memory per socket | < 40 KB steady state | Heap snapshot at 500 sockets |
| NFR-07 | Accessibility | WCAG 2.1 AA for contrast, focus order, labels; full keyboard send path; `aria-live` for incoming messages | Measured contrast light and dark (P5.4, 0 failures) + manual keyboard pass; no axe scan |
| NFR-08 | i18n of the *UI itself* | All strings in one catalog, no hardcoded copy in JSX | `grep` lint rule |
| NFR-09 | RTL support | `dir="auto"` per bubble; layout mirrors for `ar`/`he` | Visual check with an Arabic message |
| NFR-10 | Observability | Structured JSON logs with `requestId`/`socketId`; error rate and provider latency exposed | `/metrics` or log query |
| NFR-11 | Graceful shutdown | In-flight sends drain, sockets get `server:restarting`, clients reconnect | `SIGTERM` during a send |
| NFR-12 | Provider outage | System stays usable in degraded mode indefinitely | Key revoked for 10 min |
| NFR-13 | Security | All controls in [05-SECURITY](./05-SECURITY.md) implemented and checked | Security checklist signed |
| NFR-14 | Time to first contribution | A new dev runs the stack in ≤ 10 min on a clean machine | Timed dry run |
| NFR-15 | Cost | Steady-state demo cost < $5/day excluding provider credits | Budget dashboard + logs |
| NFR-16 | Browser support | Last 2 versions of Chrome, Firefox, Safari, Edge | Manual matrix |

---

## 7. Out of scope (explicit)

- Voice, video, screen share, live captions (different problem, different APIs).
- Document/file translation.
- Message editing, deletion, threads, reactions, mentions with notification routing.
- End-to-end encryption — it is **incompatible** with server-side translation. Say this out loud in
  the README so nobody assumes privacy we do not provide. See [05-SECURITY §3](./05-SECURITY.md).
- Federation, bots, webhooks, mobile native apps, offline-first CRDT sync.
- Moderation automation, profanity filtering, age gates.

---

## 8. Assumptions & constraints

| # | Assumption | If wrong |
|---|-----------|----------|
| A1 | DeepL's free Developer allowance (1.1 M characters, one-time, never resets) covers the demo | Cache aggressively; cap fan-out; past the budget, degrade to the original (no second provider) |
| A2 | Latency of provider from the deploy region ≤ 300 ms p95 | Move region, or accept FR-27 degraded path |
| A3 | Judges/users accept guest identity (no accounts) | FR-04 becomes M and Phase 3 grows |
| A4 | 2–10 people per room, ≤ 20 rooms concurrently | Re-tune rate limits and presence storage |
| A5 | Text is mostly prose; code is fenced and short | FR-29 becomes M with a real code-preservation strategy |

**Hard constraints.** Browser must run with no build-time secrets. Server must run on a single
$5-class instance for the demo. No paid feature may be required to demonstrate FR-01…FR-36.

---

## 9. Success metrics (measured, not felt)

| Metric | Instrumentation | Read at |
|--------|-----------------|---------|
| `delivery_latency_ms` p50/p95 | server timestamps on emit + client render | demo + load test |
| `translation_ms` p50/p95 by provider/cache | provider span + cache flag | every session |
| `cache_hit_ratio` | Redis counters | demo |
| `chars_billed_today` | budget service | demo |
| `messages_failed_delivery` | counter, must be 0 | demo |
| `reconnect_backfill_duplicates` | counter, must be 0 | test |

---

## 10. Open questions

| # | Question | Owner | Blocks | Default if unresolved |
|---|----------|-------|--------|----------------------|
| Q1 | Guest-only, or magic-link accounts in this cycle? | Lead | FR-02, FR-04, P3 | Guest-only |
| Q2 | Is per-message view-once language switching worth the UI space? | Design | FR-20 | Ship it behind the original-toggle menu |
| Q3 | Do we need a public room directory? | Product | FR-05..FR-11 | No — join by code only |
| Q4 | Which fallback provider if DeepL rate-limits us? | Backend | FR-27 | Resolved 2026-12-16: no fallback provider — DeepL is the only translator |

---

## 11. Traceability

| Requirement group | Phase | Contract | Tests |
|-------------------|-------|----------|-------|
| FR-01…FR-04 | P0 (FR-01), P3 (FR-02/03/04) | REST `/auth/*` | T-AUTH-* |
| FR-05…FR-11 | P1 (05/06), P3 (07–11) | REST `/rooms/*` | T-ROOM-* |
| FR-12…FR-22 | P1 (12/14), P2 (16–19), P3 (13/15/17/20) | socket `message:*` | T-MSG-* |
| FR-23…FR-30 | P2 | `providers/*`, socket `message:translate` | T-TR-* |
| FR-31…FR-36 | P3 (FR-36: P6 item 6.7) | socket `presence:*`, `typing:*`, `room:read` | T-RT-* |
| NFR-01…NFR-06 | P5 | — | T-PERF-* |
| NFR-07…NFR-09 | P5 | — | T-A11Y-* |
| NFR-10…NFR-13 | P4 | — | T-SEC-* |
