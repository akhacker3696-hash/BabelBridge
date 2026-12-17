# 06 — API Contract

**Status:** FROZEN at P0 exit. Changing this document requires a PR that updates the frontend, the
backend, and the shared schemas together. Additive changes are allowed; renames are not.

- REST base: `https://<host>/api`
- Socket.IO: same origin, namespace `/chat`, default path `/socket.io`
- All payloads JSON, UTF-8
- All timestamps ISO-8601 UTC strings
- All IDs are UUID v4 unless stated otherwise
- Canonical schemas live in `packages/shared/src/schemas/*` and are the only source of truth (G1).
  The TypeScript in this document is a **view** of those schemas, not a second definition.

---

## 1. Conventions

### 1.1 Error envelope (REST and socket acks)

```json
{
  "error": {
    "code": "RATE_LIMITED",
    "message": "You're sending messages too quickly. Try again in a few seconds.",
    "requestId": "01J8Z9K3V6Q4R2T8",
    "details": { "retryAfterMs": 4200 }
  }
}
```

- `code` is stable forever and is what code branches on.
- `message` is user-safe English, written by us, safe to display.
- `requestId` correlates with server logs. Always present.
- `details` is optional and structured; never contains provider text or internal identifiers.

### 1.2 HTTP status mapping

| Status | Codes |
|--------|-------|
| 400 | `VALIDATION_ERROR`, `MESSAGE_TOO_LONG`, `MESSAGE_EMPTY`, `TEXT_REJECTED` |
| 401 | `AUTH_REQUIRED`, `AUTH_INVALID`, `AUTH_EXPIRED` |
| 403 | `FORBIDDEN`, `ROOM_NOT_MEMBER` |
| 404 | `ROOM_NOT_FOUND`, `MESSAGE_NOT_FOUND` |
| 409 | `NAME_TAKEN` (reserved), `ROOM_CODE_COLLISION` (internal retry) |
| 413 | `PAYLOAD_TOO_LARGE` |
| 429 | `RATE_LIMITED`, `BUDGET_EXHAUSTED` |
| 503 | `SERVICE_UNAVAILABLE`, `PROVIDER_UNAVAILABLE` |
| 500 | `INTERNAL` (never a provider code) |

### 1.3 Error codes (complete list)

| Code | Meaning | Retryable by client |
|------|---------|---------------------|
| `VALIDATION_ERROR` | Payload failed schema; `details.issues` lists paths | No — fix payload |
| `MESSAGE_EMPTY` | Text empty after trim/normalization | No |
| `MESSAGE_TOO_LONG` | > 2000 chars | No |
| `TEXT_REJECTED` | Only control/zero-width chars, or disallowed chars | No |
| `AUTH_REQUIRED` | No token | No — re-auth |
| `AUTH_INVALID` | Bad signature/shape | No — re-auth |
| `AUTH_EXPIRED` | `exp` passed | Yes — re-join |
| `FORBIDDEN` | Authenticated, not allowed for this resource | No |
| `ROOM_NOT_MEMBER` | Not a member of the room | No |
| `ROOM_NOT_FOUND` | No room for that id/code | No |
| `MESSAGE_NOT_FOUND` | Message id not in this room | No |
| `MUTED` | The room owner muted this member (Phase 6.5) | No — ask the owner |
| `ROOM_FULL` | The room already has `MAX_ROOM_MEMBERS` (50) | No |
| `MEMBER_NOT_FOUND` | No such member in this room | No |
| `RATE_LIMITED` | Per-user/IP/window limit | Yes — after `retryAfterMs` |
| `PAYLOAD_TOO_LARGE` | Frame or body over the cap | No |
| `BUDGET_EXHAUSTED` | Translation budget spent | No — until reset |
| `TRANSLATION_FAILED` | Both providers failed for a target | Yes — `message:translate` |
| `PROVIDER_TIMEOUT` | Provider exceeded 2.5 s | Yes |
| `PROVIDER_RATE_LIMITED` | Provider 429 | Yes — after backoff |
| `PROVIDER_UNAVAILABLE` | 5xx / malformed / breaker open | Yes |
| `PROVIDER_QUOTA_EXCEEDED` | Provider account limit (`/v2/usage` at cap) | No |
| `SERVICE_UNAVAILABLE` | Postgres/Redis down, or draining | Yes |
| `INTERNAL` | Unhandled. Logged with `requestId`. | Maybe |

`SERVICE_UNAVAILABLE` and `INTERNAL` must never be used for a provider problem — the client's
recovery differs (retry later vs retry now with fallback).

### 1.4 Auth header

```
Authorization: Bearer <jwt>
```

Socket handshake:

```ts
io(url, {
  path: '/socket.io',
  transports: ['websocket'],
  auth: { token },          // read once at connect
  reconnectionDelayMax: 8000,
});
```

### 1.5 Rate-limit headers (REST)

```
RateLimit-Limit: 10
RateLimit-Remaining: 3
RateLimit-Reset: 7
Retry-After: 7
```

### 1.6 Idempotency

`message:send` carries a client-generated `clientId` (UUID v4). The server stores
`idem:{userId}:{clientId} → messageId` for 24 h. A repeat returns the original message with
`duplicate: true` and **no** new row, broadcast, or translation.

---

## 2. REST endpoints

### 2.1 `POST /api/auth/guest`

Creates a guest user and returns a token.

```json
// request
{ "displayName": "Mira", "language": "pt-BR" }
```

```json
// 201
{
  "token": "eyJhbGciOiJIUzI1NiIs...",
  "expiresAt": "2026-12-01T17:30:00.000Z",
  "user": {
    "id": "6f1c2a10-8f5e-4b8e-9c1a-1f2b3c4d5e6f",
    "displayName": "Mira",
    "language": "pt-BR",
    "isGuest": true
  }
}
```

- `displayName`: 1–40 chars after trim, no control chars.
- `language`: must be in `GET /api/languages`.
- Sets no cookies. Response is `Cache-Control: no-store`.
- 400 `VALIDATION_ERROR`, 429 `RATE_LIMITED`.

### 2.1a Accounts (Phase 6.3, ADR-018)

Four routes, all `Cache-Control: no-store`. Sign-up and sign-in share the guest rate-limit scope
(`auth`), because both are credential attempts.

| Route | Auth | Body | Success |
|-------|------|------|---------|
| `POST /api/auth/sign-up` | — | `{ handle, passphrase, displayName, language }` | `201` `AccountSessionDto` |
| `POST /api/auth/sign-in` | — | `{ handle, passphrase }` | `200` `SessionDto` |
| `POST /api/auth/claim` | Bearer | `{ handle, passphrase }` | `200` `AccountSessionDto` |
| `POST /api/auth/recover` | — | `{ handle, recoveryCode, newPassphrase }` | `200` `AccountSessionDto` |
| `POST /api/auth/sign-out` | Bearer | — | `204`, every session of the user revoked |

`AccountSessionDto = SessionDto & { recoveryCode: string }` — the one-time recovery code in its
`ABCD-EFGH-JKMN-PQRS` display form. It is returned **only** here and by `/recover`; the server keeps
a scrypt hash. `/recover` normalizes the code first (case, dashes, `I`/`L`→`1`, `O`→`0`), replaces
the passphrase and the recovery code, and revokes every session, so the caller's old tokens die.

`/claim` adds credentials to the caller's **existing** user row, so a guest who is already in a room
keeps the room, its messages and its read markers. A guest token only exists in the open tab, which
is exactly where the "Keep this room" button lives. A signed-in user with no rooms uses the normal
join form, and the room lands on the account.

`SessionDto` is the same envelope as §2.1 (`token`, `expiresAt`, `user`) with `user.isGuest: false`.

- `handle`: 3–32 chars, `[a-z0-9_]`, stored lowercase, unique. `passphrase`: 10–128 chars, never
  echoed, never logged.
- `AUTH_BAD_CREDENTIALS` (401) is the **only** answer to a wrong passphrase, a wrong recovery code or
  an unknown handle, and one `scrypt` runs either way. A used or replaced recovery code answers the same.
- `HANDLE_TAKEN` (409) on sign-up or claim with a used handle.
- `FORBIDDEN` (403) when `/claim` is called with a token that is not a guest.
- Account tokens carry `sid` and live 7 days. A revoked or expired session answers
  `AUTH_REQUIRED`-class `401` with `SESSION_REVOKED`, so the client drops the token and asks the user
  to sign in again. Guest tokens are unchanged and never checked against the store.

### 2.2 `GET /api/me`

```json
// 200
{
  "user": { "id": "...", "displayName": "Mira", "language": "pt-BR", "isGuest": true },
  "rooms": [{ "id": "...", "name": "Design sync", "code": "K7QM2XPD", "role": "owner", "joinedAt": "...", "unreadCount": 3 }]
}
```

`unreadCount` is `MAX(seq) - lastReadSeq` for that room, never negative, and 0 once the member
has read (FR-36). It is computed from the sequence counter, not `COUNT(*)`, so the list stays cheap
(docs/07 §6).

### 2.3 `PATCH /api/me`

```json
// request (at least one field)
{ "displayName": "Mira S.", "language": "ja" }
```

```json
// 200 — same shape as GET /api/me
```

### 2.4 `GET /api/me/sessions` and `POST /api/me/sessions/:sid/revoke` (Phase 6.3 follow-up)

```json
// 200
{ "sessions": [{ "sid": "...", "createdAt": "...", "current": true }] }
```

Newest first, live sessions only (not revoked, not expired). `current` marks the session that made
the request, so the client can offer "sign out" on the others and not on itself. `POST …/revoke`
answers `204` and kills that one token; the caller's own session keeps working.

- A `sid` that is not a UUID answers `400 VALIDATION_ERROR` before any store call.
- A `sid` that is not the caller's, or is already revoked, answers `404 NOT_FOUND` — the same answer
  for both, so a session id is not a probe. Another account's session is never touched.
- A guest has no session rows and gets `200` with an empty list; a guest token cannot use the route
  to revoke anything, because no row belongs to it.

Changing `language` affects **new** messages and the next re-render only; history is not re-rendered
(FR-03). The server recomputes nothing retroactively.

### 2.4 `POST /api/rooms`

```json
// request
{ "name": "Design sync", "defaultLanguage": "pt-BR" }
```

```json
// 201
{
  "room": {
    "id": "2a7d...",
    "name": "Design sync",
    "code": "K7QM2XPD",
    "defaultLanguage": "pt-BR",
    "ownerId": "6f1c...",
    "createdAt": "2026-11-30T17:30:00.000Z",
    "memberCount": 1
  }
}
```

- Creator becomes `owner` member atomically (transaction).
- `code`: 8 chars from `23456789ABCDEFGHJKLMNPQRSTUVWXYZ` (no `0/O/1/I`). Collision retried up to 5×.
- 429 `RATE_LIMITED` (5/hour).

### 2.5 `POST /api/rooms/:code/join`

```json
// 200
{
  "room": { "id": "...", "name": "Design sync", "code": "K7QM2XPD", "defaultLanguage": "pt-BR",
            "ownerId": "...", "createdAt": "...", "memberCount": 4 },
  "members": [
    { "userId": "...", "displayName": "Mira", "language": "pt-BR", "role": "owner", "lastReadSeq": 128 },
    { "userId": "...", "displayName": "Kenji", "language": "ja", "role": "member", "lastReadSeq": 126 }
  ]
}
```

- `lastReadSeq` is the highest `seq` this member has seen (0 before the first read, FR-36).
- Idempotent: joining twice is `200` and does not duplicate the membership row.
- 404 `ROOM_NOT_FOUND`, 429 `RATE_LIMITED`.
- After a successful join the client connects (or emits `room:join`) — REST does **not** put the
  socket in the room.

### 2.6 `GET /api/rooms/:id`

Returns room + members (the join response shape). 403 `ROOM_NOT_MEMBER` for non-members.

### 2.7 `GET /api/rooms/:id/messages`

Query: `?beforeSeq=<int>&limit=<1..100, default 50>`

```json
// 200
{
  "messages": [
    {
      "id": "...",
      "roomId": "...",
      "authorId": "...",
      "seq": 128,
      "text": "Bom dia! Pronto para a reunião?",
      "detectedSourceLang": "pt",
      "createdAt": "2026-11-30T17:31:00.000Z",
      "translations": {
        "ja": { "text": "おはようございます！会議の準備はできましたか？", "status": "cached", "provider": "deepl" }
      }
    }
  ],
  "hasMore": true,
  "nextBeforeSeq": 79
}
```

### 2.7a `GET /api/rooms/:id/messages/:messageId/edits` (FR-43)

```json
// 200 — every replaced version, oldest first; `[]` before the first edit
{ "edits": [{ "text": "Bom dia!", "editedAt": "2026-11-30T17:35:00.000Z" }] }
```

Any member of the room may read it: the point of the feature is that nobody has to trust the
author's word about what was said. The current text is **not** in the list; it lives on the message.

- Not a member ⇒ `403 ROOM_NOT_MEMBER`.
- Unknown message, or a message that belongs to another room ⇒ `404 MESSAGE_NOT_FOUND`.
- A deleted message takes its history with it, so it answers `404` too.

- Ordered by `seq` **ascending** in the response; the client prepends on scroll-up.
- `translations` is filtered to the caller's language (plus nothing else) to keep payloads small;
  diagnostics mode may request others via `message:translate`.
- No `OFFSET`. `nextBeforeSeq` = lowest `seq` in the page.
- 403 `ROOM_NOT_MEMBER`, 400 `VALIDATION_ERROR`.

### 2.8 `POST /api/rooms/:id/leave`

`204 No Content`. Removes membership; server also removes all of the user's sockets from
`room:<id>` and broadcasts presence.

### 2.9 `POST /api/rooms/:id/code/rotate`

Owner only. Returns `{ "code": "NEWCODE2" }`. The old code stops resolving immediately (FR-10).
403 for non-owners.

### 2.9a `GET|PUT /api/rooms/:id/glossary` (FR-44, Phase 6.2)

```json
// 200 — both verbs answer the stored list, alphabetical
{ "terms": ["BabelBridge", "Zephyr"] }
```

`PUT` body: `{ "terms": ["BabelBridge", "Zephyr"] }` — `.strict()`, 1–60 characters each,
50 terms at most. The list is replaced whole, so a save that drops a term removes it.
Terms are trimmed and de-duplicated case-insensitively (first spelling wins).

- `GET`: any member. A non-member gets `403 ROOM_NOT_MEMBER`.
- `PUT`: owner only. A member who is not the owner gets `403 FORBIDDEN`; a stranger gets
  `403 FORBIDDEN` too, so the answer never reveals the room's owner.
- 400 `VALIDATION_ERROR` for an unknown key, a one-letter term, or more than 50 terms.

### 2.9b `PUT /api/rooms/:id/members/:userId/mute` (FR-46, Phase 6.5)

Body: `{ "muted": true }` (`.strict()`, boolean). Answer: `{ "userId": "...", "muted": true }`.

The body carries the state, not a toggle, so two tabs cannot flip each other's choice. Muting
stops `message:send` and `message:edit` from that member with `403 MUTED`; it does not remove
them, hide their old messages or stop their reads.

- Owner only: `403 FORBIDDEN` for any other caller, including a plain member.
- Muting yourself: `403 FORBIDDEN` — that is a leave or a sign-out, not moderation.
- Not a member: `404 MEMBER_NOT_FOUND`.
- A guest is mappable like any member; the mute lives on the membership, so a rejoin keeps it.

### 2.9c `POST /api/rooms/:id/messages/:messageId/report` and `GET /api/rooms/:id/reports` (FR-45)

Report body: `{ "reason": "spam" | "abuse" | "offensive" | "other" }` (`.strict()`). Answer:
`204 No Content`, whether this is the first flag or a repeat: one member has one flag per message,
and the first reason stands.

```json
// GET /api/rooms/:id/reports — 200, owner only, newest first
{
  "reports": [
    {
      "messageId": "...",
      "messageText": "buy this now",
      "reporterId": "...",
      "reporterName": "Kenji",
      "reason": "spam",
      "createdAt": "2026-12-13T18:02:00.000Z"
    }
  ]
}
```

- Report: a member of the room only (`403 ROOM_NOT_MEMBER`); not your own message
  (`403 FORBIDDEN`); the message must be in that room (`404 MESSAGE_NOT_FOUND`).
- Read: the room's owner only (`403 FORBIDDEN`); a deleted message takes its flags with it.

### 2.9d `GET|PUT /api/rooms/:id/settings` (FR-27, Phase 6.6)

```json
// 200 — both verbs
{ "provider": "default", "available": ["default", "deepl"] }
```

`PUT` body: `{ "provider": "default" | "deepl" }` (`.strict()`). `default` follows
the server's `PROVIDER`; `deepl` names the only vendor this app talks to (Google was removed on
2026-12-16, ADR-020). `available` lists only the choices this deployment can actually reach.
The choice applies to messages sent from now on; stored translations are not rewritten, and the
cache key includes the provider name. The web Translation panel no longer shows this picker; the
endpoint stays for API callers.

- `GET`: any member (`403 ROOM_NOT_MEMBER` for a stranger).
- `PUT`: owner only; anyone else gets `403 FORBIDDEN`.
- A provider outside `available` gets `400 VALIDATION_ERROR`.

### 2.9e `POST /api/rooms/:id/messages/:messageId/translation-report` and `GET /api/rooms/:id/translation-reports` (FR-27, Phase 6.6)

Report body: `{ "targetLang": "ja" }` (`.strict()`). Answer: `204 No Content`, whether this
is the first flag or a repeat: one reader has one flag per message and target language.

```json
// GET /api/rooms/:id/translation-reports — 200, owner only, newest first
{
  "reports": [
    {
      "messageId": "...",
      "messageText": "Our new Zephyr release ships on Friday",
      "targetLang": "ja",
      "translatedText": "新しいゼファーのリリースは金曜日に公開されます",
      "reporterId": "...",
      "reporterName": "Kenji",
      "createdAt": "2026-12-13T18:02:00.000Z"
    }
  ]
}
```

- Report: a member of the room only (`403 ROOM_NOT_MEMBER`); the message must be in that
  room (`404 MESSAGE_NOT_FOUND`); a language with no stored translation gets
  `400 VALIDATION_ERROR`. The author may flag a translation of their own message.
- Read: the room's owner only (`403 FORBIDDEN`). A flag is a signal, not a rewrite: the
  stored translation is unchanged. A deleted or edited message takes its flags with it.

### 2.10 `GET /api/languages`

```json
// 200 — Cache-Control: public, max-age=86400
{
  "languages": [
    { "code": "pt-BR", "name": "Português (Brasil)", "nativeName": "Português (Brasil)", "dir": "ltr",
      "deepl": "PT-BR" },
    { "code": "ja", "name": "Japanese", "nativeName": "日本語", "dir": "ltr",
      "deepl": "JA" },
    { "code": "ar", "name": "Arabic", "nativeName": "العربية", "dir": "rtl",
      "deepl": "AR" }
  ]
}
```

All 30 languages in the table have a DeepL target code (2026-12-16; Arabic, Hebrew, Hindi, Thai and
Vietnamese included). `deepl` stays nullable for a future language DeepL cannot serve: there is no
fallback provider (ADR-020), so the adapter reports `TRANSLATION_FAILED` honestly and the original is
shown. Never silently translate to the wrong language.

### 2.11 Operational endpoints

| Route | Auth | Purpose |
|-------|------|---------|
| `GET /healthz` | none | Liveness + dependency summary. `200` even when degraded; body says which part |
| `GET /readyz` | none | `200` only when DB + Redis are reachable (LB uses this) |
| `GET /metrics` | token or private network | Prometheus text (NFR-10) |

```json
// GET /healthz
{
  "status": "degraded",
  "version": "0.4.1",
  "commit": "a1b2c3d",
  "uptimeSec": 4123,
  "db": "ok",
  "redis": "ok",
  "providers": {
    "deepl": { "ok": true, "usage": { "count": 18422, "limit": 500000 } }
  },
  "budget": { "globalUsedToday": 18422, "globalCap": 500000 },
  "limits": { "sendPer10s": 10, "fanoutLangs": 5 }
}
```

`/healthz` must not leak secrets — it reports `ok`/`detail`, never a key or a provider body.

---

## 3. Socket.IO — namespace `/chat`

### 3.1 Connection lifecycle

1. Client obtains a JWT via REST.
2. `io.connect({ auth: { token }, transports: ['websocket'] })`.
3. Server middleware verifies the token. Failure sends `connect_error` with
   `err.data.code ∈ {AUTH_REQUIRED, AUTH_INVALID, AUTH_EXPIRED}` and closes.
4. On success, `socket.data.user = { id, displayName, language }`.
5. Client emits `room:join` with `sinceSeq` (null on cold start).
6. On `disconnect`, the server clears presence and typing keys in a `finally` block.

### 3.2 Ack envelope (every client→server event)

```ts
type Ack<T> =
  | { ok: true; data: T }
  | { ok: false; error: { code: ErrorCode; message: string; details?: Record<string, unknown> } };
```

Client-side rule: **ack timeout is 1 000 ms**. No ack ⇒ treat as failure and follow the offline/retry
policy. Never leave a promise pending on an ack.

### 3.3 Client → server events

#### `room:join`

```ts
// payload
{ roomId: string; sinceSeq?: number | null }
// ack data
{ room: RoomSummary; members: Member[]; messages: Message[]; lastSeq: number }
```

- Validates membership. `ROOM_NOT_MEMBER` if not a member (same code as REST §2.6, so one client branch covers both transports).
- `messages` = up to 200 with `seq > sinceSeq` (or the last 50 when `sinceSeq` is null), ascending.
- Server adds the socket to `room:<roomId>` and to `user:<userId>` (idempotent).
- Translates **lazily**: the response contains the caller's language only; a client that needs more
  emits `message:translate`.

#### `room:leave`

```ts
{ roomId: string } // ack data: { left: true }
```

#### `message:send`

```ts
// payload
{
  clientId: string;     // uuid v4, idempotency key
  roomId: string;
  text: string;         // 1..2000
  lang?: string;        // sender's language hint; server still detects
}
// ack data
{ messageId: string; seq: number; serverAt: string; duplicate: boolean }
```

Guarantees:

- Ack **after** persistence, **before** translations.
- `duplicate: true` means the message already existed; the client reconciles silently.
- Rate limit: 10/10 s per user. Over ⇒ `RATE_LIMITED` with `details.retryAfterMs`.
- Server broadcasts `message:new` to the room, then `message:translated` per target.

#### `message:edit`

Author-only replacement of one message's text (Phase 6.4).

```ts
// payload
{ roomId: string; messageId: string; text: string }   // 1..2000, same sanitiser as a send
// ack data
{ message: { id, roomId, authorId, seq, text, detectedSourceLang, createdAt, editedAt, translations } }
```

- Same checks as delete: `ROOM_NOT_MEMBER`, `FORBIDDEN` (not the author), `MESSAGE_NOT_FOUND`
  (wrong room, or already deleted). Same write budget as `message:send`.
- The stored translations of the old text are deleted in the same write, so the response has
  `translations: {}` and `editedAt` set. The `seq` never changes.
- Ack first, then `message:edited` to the room, then the normal translation fan-out
  (`message:translated` per language). Clients drop their cached translations on `message:edited`.
- The message's stored source language (`detectedSourceLang`, the sender's language when the
  message was sent) is used again, not the editor's current profile language. A row with no stored
  value falls back to the editor's session language. Edits are not detected: an edit written in
  another language still keeps the message's source language.

#### `message:delete`

Author-only removal of one message (Phase 6.4).

```ts
// payload
{ roomId: string; messageId: string }
// ack data
{ messageId: string; roomId: string; seq: number }
```

- Membership first, then ownership. A member who is not the author gets `FORBIDDEN`; a non-member
gets `ROOM_NOT_MEMBER`; a message from another room, or one already gone, gets `MESSAGE_NOT_FOUND`.
- The row and its translations are **deleted**. The `seq` is not reused, so every other message keeps
  its place and a reconnect cursor still moves forward.
- Same write budget as `message:send` (10/10 s per user).
- Broadcasts `message:deleted` to the whole room, the author included, so every tab converges.
- Not implemented: the unread badge can overstate by one per deleted message until the member reads
  the room (`unreadCount` stays `MAX(seq) - lastReadSeq`).

#### `message:translate`

Manual/backfill translation for a specific message and target language.

```ts
{ messageId: string; targetLang: string }
// ack data
{ messageId: string; targetLang: string; text: string; status: TranslationStatus; provider?: string }
```

- Rate limited 30/min. Membership required.
- Deduped: concurrent identical requests share one provider call (coalescing lock).
- Never trusts a client-supplied `text` — the source is always the stored original.

#### `typing:start` / `typing:stop`

```ts
{ roomId: string } // ack data: { ok: true } (no-op if coalesced)
```

Coalesced to at most one broadcast per user per 2 s. Server sets/clears a 3 s TTL key.

#### `presence:heartbeat`

```ts
{ roomId: string } // ack data: { ttlSec: 30 }
```

Sent every 15 s while the tab is visible. Refreshes the presence TTL. Coalesced server-side.

#### `room:read`

```ts
// payload — the highest seq the reader has actually seen on screen
{ roomId: string; upToSeq: number }
// ack data — the value now stored (clamped to the room's newest seq)
{ upToSeq: number }
```

- Membership required; anything else is `ROOM_NOT_MEMBER`.
- Monotonic: a lower `upToSeq` changes nothing and the ack returns the stored, higher value. A stale tab cannot un-read messages.
- Clamped to the room's `MAX(seq)`, so a client that is ahead of the server cannot mark unseen messages as seen.
- Rate limited with the `translate` bucket (30/min) is **not** applied: this fires on read, not on a paid call, and it is cheap. It is throttled client-side to one emit per new `seq`.
- Broadcast as `room:read` to the other members; never echoed to the reader.

### 3.4 Server → client events

#### `message:new`

```ts
{
  message: {
    id: string;
    roomId: string;
    authorId: string;
    seq: number;
    text: string;              // original, verbatim
    detectedSourceLang: string | null;
    createdAt: string;
    editedAt: string | null;   // set when the author edited the text (6.4)
    translations: {            // may be empty at first
      [lang: string]: { text: string; status: TranslationStatus; provider?: string };
    };
  };
}
```

Sent to `room:<roomId>` **except** the emitting socket (which already has its optimistic message and
will reconcile on ack). If the author has several tabs, the other tabs receive it normally.

#### `message:edited`

```ts
{ message: MessageDto }   // new text, editedAt set, translations: {}
```

Sent to `room:<roomId>` including the author's other tabs. Then the usual `message:translated`
events arrive for every reader language.

#### `message:deleted`

```ts
{ messageId: string; roomId: string; seq: number }
```

Sent to `room:<roomId>` including the author. Clients remove the bubble by `messageId`; the removal
is idempotent, because the author's own tab also removes it from the ack. There is no tombstone and
no undo: the deleted text is not recoverable.

#### `message:translated`

```ts
{
  messageId: string;
  roomId: string;
  translations: {
    [lang: string]: {
      text: string;
      status: "translated" | "cached" | "same";
      provider?: "deepl" | "fake";
      latencyMs?: number;      // omitted in production
    };
  };
  failed?: { [lang: string]: { code: ErrorCode } };
}
```

One event per message, containing **all** target languages that resolved in this pass. Clients merge
by `messageId` + language; a later event for the same pair overwrites (last write wins, and the
content is identical anyway).

#### `message:partial` (FR-48)

```ts
{ messageId: string; roomId: string; targetLang: string; text: string }
```

Only for a message of 240 characters or more. The translation is done sentence by sentence, and
this event carries **the text so far** (not the new sentence alone), so a reader can start at the
first sentence. One event per finished sentence except the last; `message:translated` then arrives
with the whole text. A client that ignores this event loses only the shorter wait. A client must
never shorten what it shows: a partial older than the current text is dropped.

Failure rule: when `message:translated` lists a language in `failed`, the client replaces any
partial for that language with `{ text: <original>, status: "failed" }`. The reader then sees the
original text and the "translation unavailable" label, never a cut-off sentence presented as the
whole message. A failure is not undone by a late partial; only a later successful
`message:translated` (a retry) replaces it.

#### `presence:update`

```ts
{ roomId: string; members: { userId: string; displayName: string; language: string; online: boolean }[] }
```

Full snapshot, not a delta — it is small (≤ tens of members) and eliminates ordering bugs.

#### `typing:update`

```ts
{ roomId: string; userId: string; displayName: string; isTyping: boolean }
```

Never echoed to the typist.

#### `room:read`

```ts
{ roomId: string; userId: string; upToSeq: number }
```

Another member has seen up to `upToSeq` (FR-36). Clients merge it monotonically; the sender
renders "Seen by N" when N other members have read past that message's `seq`.

#### `usage:warning`

```ts
{ scope: "user" | "global"; usedChars: number; capChars: number; resetsAt: string }
```

At most once per user per hour at 80 %.

#### `system:notice`

```ts
{ level: "info" | "warn"; code: "SERVER_RESTARTING" | "TRANSLATION_DEGRADED" | "BUDGET_PAUSED"; message: string }
```

#### `system:error`

```ts
{ code: ErrorCode; message: string; requestId?: string }
```

Only for failures with no initiating client event. Anything caused by an event goes in that event's
ack.

---

## 4. Translation status semantics

| Status | Meaning | UI |
|--------|---------|-----|
| `translated` | Fresh provider call succeeded | Normal bubble |
| `cached` | Served from Redis | Normal bubble (identical treatment) |
| `same` | Source already the reader's language | Normal bubble, no label |
| `failed` | The provider failed or timed out | Original + "Translation unavailable" + retry |
| `budget_exhausted` | Cap reached | Original + "Translation paused" (neutral, not an error) |

The client must render all six. A missing case is a UI bug (FR-35).

---

## 5. Ordering, dedupe, and versioning rules

1. **Order by `seq`**, ascending, always. Never by `createdAt` or arrival.
2. **Dedupe by `message.id`** in the client store; a reconnect can deliver a message twice.
3. `seq` gaps are legal (a failed insert burns a number). Never assert `seq === previous + 1`.
4. Additive fields are allowed without a version bump. Removing/renaming a field is a breaking change
   and requires a contract PR plus both sides in the same merge.
5. Unknown fields from the server must be ignored by the client (forward compatibility). Unknown
   fields from the client are **rejected** by `.strict()` schemas.
6. Every event name is `domain:action`. Server→client uses past tense (`message:translated`),
   client→server uses imperative (`message:send`). Do not invent a third style.

---

## 6. Contract test checklist

- [ ] Each Zod schema: 1 valid + 1 invalid fixture, both asserted
- [ ] Ack shape asserted for success and for one error code per event
- [ ] `message:send` twice with the same `clientId` ⇒ one row, `duplicate: true`
- [ ] `room:join` with `sinceSeq` returns only newer messages, ascending
- [ ] Non-member `room:join` ⇒ `FORBIDDEN` and no socket room entry
- [ ] Expired token ⇒ `connect_error` with `AUTH_EXPIRED`
- [ ] `GET /api/rooms/:id/messages` for a non-member ⇒ 403
- [ ] `translations` in a REST history response contains only the caller's language
- [ ] `/healthz` reports provider state without leaking a key
- [ ] `room:read` from a non-member ⇒ `ROOM_NOT_MEMBER`; a lower `upToSeq` never lowers the marker
