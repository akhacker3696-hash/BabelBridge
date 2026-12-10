# 03 — Architecture

**Status:** Frozen for P0–P5 · Decisions recorded in [11](./11-RISK-AND-DECISIONS.md)

This document describes *why* the system is shaped this way. Wire-level details live in
[06-API-CONTRACT](./06-API-CONTRACT.md); storage details in [07-DATA-MODEL](./07-DATA-MODEL.md).

---

## 1. Architectural drivers

| Driver | Consequence |
|--------|-------------|
| Translation must feel instant | Translate on the **write** path, cache aggressively, never block the sender's own bubble |
| Cost is per character | Deduplicate by *target language*, not by user; cache by content hash; enforce budgets |
| The provider is a third party that will fail | Provider adapter interface, timeouts, bounded retries, fallback provider, degraded delivery |
| Chat is a realtime multi-writer system | One authoritative ordering (`seq`), idempotent sends, backfill on reconnect |
| Must scale past one process to be credible | Redis adapter + stateless nodes + websocket-only transport (no sticky sessions) |
| Must be buildable in a hackathon | Modular monolith: one Node process serves REST + websocket; Postgres + Redis only |

The last two are in tension. Resolution: **modular monolith with hard internal layers**, so the
translation service can be extracted later without touching handlers. We do not build microservices
for a 36-hour project.

---

## 2. System context (C4 level 1)

```mermaid
graph TB
    S[Sender browser]
    R[Reader browser]
    M[Moderator browser]
    APP[BabelBridge<br/>Node 20 + Socket.IO]
    DL[DeepL API<br/>primary]
    GG[Google Translation v3<br/>fallback]

    S -->|HTTPS + WSS| APP
    R -->|HTTPS + WSS| APP
    M -->|HTTPS + WSS| APP
    APP -->|server-side only| DL
    APP -.->|failover| GG
```

No provider credential or provider endpoint ever reaches a browser. The browser knows *language
codes*, never *which provider* served a translation.

---

## 3. Containers (C4 level 2)

```mermaid
graph LR
    subgraph Browser
        UI[React SPA<br/>Vite + TS + Tailwind]
        SC[socket.io-client<br/>websocket only]
        UI --- SC
    end

    subgraph Server["Node process (N replicas)"]
        HTTP[Express<br/>REST + health]
        IO[Socket.IO<br/>/chat]
        SVC[Services<br/>message · room · presence<br/>translation · budget]
        PROV[Provider chain<br/>DeepL → Google]
        HTTP --> SVC
        IO --> SVC
        SVC --> PROV
    end

    PG[(PostgreSQL 16<br/>users, rooms, messages)]
    RD[(Redis 7<br/>adapter pub/sub, presence<br/>cache, limits, seq)]

    SC --> HTTP
    SC --> IO
    SVC --> PG
    SVC --> RD
    IO --> RD
    PROV --> DL[DeepL]
    PROV --> GG[Google v3]
```

### 3.1 Responsibilities

| Container | Owns | Must never |
|-----------|------|-----------|
| **Web (React)** | Rendering, optimistic UI, offline queue, reconnect policy, language preference | Hold keys, decide translations, trust its own clock for ordering |
| **HTTP (Express)** | Auth, room CRUD, history pagination, health/metrics | Duplicate business rules the socket path also needs |
| **Socket.IO** | Connection lifecycle, auth middleware, validation, acks, room fan-out | Do provider I/O inline on the send path |
| **Services** | Business rules, ordering, idempotency, fan-out, budgets | Import `socket.io` or Express types |
| **Provider chain** | HTTP to DeepL/Google, normalization, timeouts, breaker, fallback | Leak provider error bodies upward |
| **PostgreSQL** | Durable truth: users, rooms, memberships, originals | Store a translation as canonical content |
| **Redis** | Ephemeral: pub/sub, presence, cache, limits, budgets, `seq` | Be the only store for anything a user would miss |

---

## 4. Message lifecycle (critical path)

Constraint: **neither the sender's bubble nor the reader's bubble may wait on the provider.**
Persistence and delivery come first; translations follow as an event.

```mermaid
sequenceDiagram
    autonumber
    participant S as Sender (pt)
    participant IO as Socket.IO node A
    participant MS as MessageService
    participant PG as Postgres
    participant RD as Redis
    participant TS as TranslationService
    participant DP as DeepL
    participant R as Reader (ja)

    S->>IO: message:send {clientId, roomId, text}
    IO->>IO: zod validate + membership check
    IO->>RD: SETNX idem:{userId}:{clientId} (24h)
    alt duplicate clientId
        RD-->>IO: existing messageId
        IO-->>S: ack {ok, data:{messageId, seq, duplicate:true}}
    else new
        IO->>MS: create(roomId, userId, text)
        MS->>RD: INCR seq:room:{roomId}
        MS->>PG: INSERT message (original, seq)
        MS-->>IO: Message
        IO-->>S: ack {ok, data:{messageId, seq, serverAt}}
        IO->>IO: io.to(room).emit('message:new', {original, translations:{}})
        IO->>TS: translateForRoom(message, targets=[ja])
        TS->>RD: GET tr:v1:* per target
        alt cache hit
            RD-->>TS: cached text
        else miss
            TS->>DP: POST /v2/translate {text, target_lang}
            DP-->>TS: translated + detected_source_language
            TS->>RD: SETEX tr:v1:* (30d) + INCRBY usage
        end
        TS-->>IO: {ja: "..."}
        IO->>IO: io.to(room).emit('message:translated', {messageId, translations})
        R->>R: render ja text
    end
```

Ordering: **ack → broadcast original → broadcast translations.** The reader briefly sees the original
(or a subtle translating shimmer) rather than a spinner that blocks the room. On a cache hit the gap
is < 20 ms and imperceptible.

### 4.1 Fan-out set

```
targets = distinct(onlineMembers.map(m => m.preferredLanguage))
targets = targets.filter(l => l !== detectedSourceLang).slice(0, MAX_FANOUT_LANGS)
```

- `MAX_FANOUT_LANGS = 5` (FR-24): a 20-language room does not make 20 provider calls; the rest are
  lazy `message:translate`.
- Only **online** members are eagerly translated. History is lazy: a join emits a batched
  `message:translate` for the visible page.
- If detection says `src === tgt`, skip and mark `status: "same"` (FR-26).

### 4.2 Why the cache is keyed by content

The same sentence twice, or a hundred "thanks!", must cost one call forever.
Key: `sha256(normalize(text))` where normalization is NFC + trim + collapse internal whitespace —
**not** lowercasing (case is semantic in German nouns). Namespace `tr:v1:` is versioned so a provider
switch cannot silently serve stale-model output.

---

## 5. Translation subsystem

```mermaid
graph TB
    A[translate request] --> B{src == tgt?}
    B -->|yes| C[status: same, 0 cost]
    B -->|no| D{cache hit?}
    D -->|yes| E[status: cached]
    D -->|no| F{budget ok?}
    F -->|no| G[status: budget_exhausted<br/>deliver original]
    F -->|yes| H[provider chain]
    H --> I{DeepL}
    I -->|ok| J[status: translated]
    I -->|timeout / 429 / 5xx| K{retry once}
    K -->|ok| J
    K -->|fail| L{Google v3}
    L -->|ok| J2[status: fallback]
    L -->|fail| M[status: failed<br/>deliver original + retry job]
    J --> N[cache + budget increment]
    J2 --> N
```

### 5.1 Internal contract

```ts
export type TranslateInput = {
  text: string;
  sourceLang: string | null;   // null = auto-detect
  targetLang: string;
};

export type TranslateOutput = {
  text: string;
  detectedSourceLang: string;
  provider: 'deepl' | 'google';
  billedChars: number;
};

export interface TranslationProvider {
  readonly name: 'deepl' | 'google';
  supports(lang: string): boolean;
  translate(input: TranslateInput, signal: AbortSignal): Promise<TranslateOutput>;
  healthCheck(): Promise<{ ok: boolean; detail?: string }>;
}
```

This interface is the seam that makes the system testable: tests inject a fake provider, so no test
needs the network ([02-RULES §11](./02-RULES.md)).

### 5.2 Provider specifics (verified against vendor docs)

**DeepL**

- `POST https://api.deepl.com/v2/translate`; **`:fx` keys (free Developer plan) use
  `https://api-free.deepl.com`**. The adapter picks the host from the key suffix.
- Headers: `Authorization: DeepL-Auth-Key <key>`, `Content-Type: application/json`.
- Body: `{ "text": ["..."], "target_lang": "JA", "source_lang": "PT", "preserve_formatting": true }`;
  omitting `source_lang` auto-detects.
- Response: `{ "translations": [{ "detected_source_language": "PT", "text": "..." }] }`.
- Limits: request body ≤ 128 KiB, header ≤ 16 KiB. Multiple `text` entries are translated
  **independently** (no shared context) — never split one sentence across entries.
- Codes are ISO 639, case-insensitive, some regional (`EN-US`, `PT-BR`).
- `GET /v2/usage` returns `character_count` / `character_limit`; surface it on `/healthz`.
- The free **Developer** plan is **1 000 000 characters, one-time, and never resets**; the legacy
  API Free plan (500 000/month) is closed to new accounts, so do not plan on a monthly refill. One
  demo campaign is ~30 000 short messages — plenty, if the cache and fan-out cap are in place.
- Characters are billed **per target language**, so a message fanned out to three languages costs
  three times its length. This is why `MAX_FANOUT_LANGS` is a cost control, not a style choice.
- `context` and glossaries change billing semantics — Phase 6 only.

**Google Cloud Translation v3 (fallback)**

- `POST https://translation.googleapis.com/v3/projects/{projectId}:translateText`
- Auth: OAuth 2.0 bearer from a service account. Cache the token until ~5 min before expiry; never
  fetch per request.
- Body: `{ "contents": ["..."], "targetLanguageCode": "ja", "sourceLanguageCode": "pt", "mimeType": "text/plain" }`
- Response: `{ "translations": [{ "translatedText": "...", "detectedLanguageCode": "pt" }] }`
- Codes are **lowercase** ISO-639-1 — the adapter normalizes at the boundary; the rest of the app sees
  only the canonical form from `packages/shared`.
- Enabled only when credentials are present; otherwise `supports()` is false and the chain is
  DeepL-only.

### 5.3 Timeouts, retries, breaker

| Knob | Default | Rationale |
|------|---------|-----------|
| Connect timeout | 800 ms | A slow TLS handshake means a sick network |
| Total timeout | 2500 ms | NFR-02; beyond this the original serves the reader better |
| Retry | 1, only on 429/500/502/503/504 | Translation is idempotent |
| Backoff | 150 ms × 2^n + jitter 0–100 ms | Avoid a thundering herd on 429 |
| Breaker | 5 consecutive failures → open 30 s, half-open probe | Stop paying latency for a dead provider |
| Provider concurrency / node | 20 | Protects the event loop and the provider limit |

Retries are **per target language**, so one bad language does not re-bill the others.

### 5.4 Budget enforcement

Two Redis counters, incremented by `billedChars` after each successful call:

- `usage:user:{userId}:{YYYY-MM}` — soft cap, default 50 000 chars/month (guests 20 000).
- `usage:global:{YYYY-MM-DD}` — hard cap, default 500 000 chars/day.

At ≥ 80 %: one `usage:warning` per user per hour. At 100 %: no provider call, target returns
`budget_exhausted`, reader sees the original with a neutral notice, app stays usable.
Counters are written before caching so a crash cannot under-count.

A cache hit bills nothing, so the cache is consulted *before* the budget: an exhausted cap must
not hide a translation we already own. The cap only gates calls that would actually be paid for.
The spend is charged to the author, since their message causes the calls.

> This is the control that stops a stranger from spending the hackathon's credit in four minutes.
> Treat it as security, not nicety ([05-SECURITY T-09](./05-SECURITY.md)).

---

## 6. Ordering, delivery, reconnect

### 6.1 Ordering

- `seq` is a per-room `INCR seq:room:{id}`, assigned in the service before the insert, stored on the row.
- Clients sort by `seq`, never by local arrival time. Two nodes racing produce a gap-free order because
  `INCR` is atomic. A failed insert burns a number — clients tolerate gaps, they only need monotonicity.
- `createdAt` is displayed, never used for ordering.

### 6.2 Reconnect and backfill

```mermaid
sequenceDiagram
    participant C as Client
    participant IO as Server
    participant PG as Postgres
    C->>IO: connection {auth.token}
    IO-->>C: connect
    C->>IO: room:join {roomId, sinceSeq}
    IO->>PG: SELECT ... WHERE room_id=$1 AND seq>$2 ORDER BY seq LIMIT 200
    IO-->>C: ack {ok, data:{messages, members, lastSeq}}
```

- The client keeps the highest rendered `seq` in memory for the session; a cold reload asks for the
  last page instead.
- Backfill is bounded (`LIMIT 200`); more shows "load more", never a 2 000-message burst.
- Client dedupe by `messageId` is mandatory — a reconnect can race a live broadcast of the same
  message. O(1) via a `Map<messageId, Message>`.

### 6.3 Optimistic sends and the offline queue

> Numbered section, not a phase. Accounts (P6 6.3) add one service behind `services/accounts.ts`:
> `createAccountService` hashes a passphrase with `scrypt`, inserts a `sessions` row, and signs a JWT
> whose `sid` claim points at it. `createTokenService` takes an optional `SessionCheck` and consults it
> on every verify, which is the only join between auth and the store. The HTTP layer is unchanged in
> shape: the routes in `http/routes/auth.ts` return the same `SessionDto` as `/auth/guest`.

1. Emit; render with `clientId`, `status: "sending"`.
2. Ack ⇒ replace by `clientId` (never by index), `status: "sent"`.
3. Ack timeout (1 s) or disconnect ⇒ keep `sending`, enqueue, retry with backoff 250 ms → 8 s + jitter.
   After 5 attempts ⇒ `failed` + manual retry.
4. Server dedupe by `clientId` makes retry-after-lost-ack safe (FR-15).

### 6.4 Presence and typing

- Presence: `SET presence:room:{id}:{userId} <socketId> EX 30`, refreshed every 15 s **only while the
  tab is visible**. TTL is the disconnect story — no ghost users after a closed lid.
- Typing: `SETEX typing:{roomId}:{userId} 3 1`, cleared on send/blur. Never persisted, never echoed to
  the typist.

---

## 7. Scaling model

```mermaid
graph LR
    LB[Load balancer] --> N1[Node A]
    LB --> N2[Node B]
    LB --> N3[Node C]
    N1 --> RD[(Redis)]
    N2 --> RD
    N3 --> RD
    N1 --> PG[(Postgres)]
    N2 --> PG
    N3 --> PG
```

- **Stateless nodes.** No in-memory session, no in-memory room registry; all coordination in Redis.
- **Redis adapter** needs two clients — one publishing, one duplicated for subscribing, because a
  connection in subscriber mode cannot issue normal commands:

```ts
// apps/server/src/realtime/io.ts (shape, not final code)
import { createClient } from 'redis';
import { createAdapter } from '@socket.io/redis-adapter';

const pubClient = createClient({ url: config.REDIS_URL });
const subClient = pubClient.duplicate();
await Promise.all([pubClient.connect(), subClient.connect()]);
io.adapter(createAdapter(pubClient, subClient));
```

  `@socket.io/redis-adapter` 7.x+ is required for Socket.IO 4.3.1+.
- **No sticky sessions**, because the client uses `transports: ['websocket']`. Sticky sessions are only
  needed for the HTTP long-polling handshake. Trade-off: no automatic fallback for proxies that block
  WS — accepted, all target browsers support it (NFR-16).
- **Postgres is the bottleneck before Redis.** Index `messages(room_id, seq)`; no `OFFSET` pagination
  past page 1 (use `seq < $cursor`).
- **Node count for the demo:** 2 — proves the adapter live, not just in a test.

---

## 8. Failure modes

| Failure | Detection | Behaviour | User sees |
|---------|-----------|-----------|-----------|
| Provider 5xx | HTTP status | Retry once, then fallback | Normal message, slightly later |
| Provider timeout | 2.5 s abort | Same | Normal message; "late" marker in dev |
| Rate limited | 429 | Backoff then fallback | Normal, maybe `status: "fallback"` |
| Both providers down | Breaker open | Original + retry job | Original + "Translation unavailable" chip |
| Budget exhausted | Counter ≥ cap | No provider call | Original + "Translation paused" |
| Redis down | Client error events | **Refuse writes**, degrade reads | "Reconnecting…", sends queued |
| Postgres down | Query error | Refuse sends `SERVICE_UNAVAILABLE`, socket stays up | "Can't send right now" |
| Node crash | LB health | Reconnect elsewhere, backfill by `seq` | Brief "Reconnecting…", nothing lost |
| Deploy mid-chat | SIGTERM | Drain, `server:restarting`, close after 5 s | Banner + auto-reconnect |
| Clock skew | `serverAt` vs client | Clock is display-only; ordering is `seq` | Nothing wrong |

**Redis is on the write path** (idempotency key, `seq`). If it is down, the honest behaviour is to
reject sends rather than risk duplicates or unordered messages. A partial system that lies is worse
than one that pauses.

---

## 9. Security architecture (summary)

Full model in [05-SECURITY](./05-SECURITY.md). Shape:

- Every socket authenticates in middleware; no anonymous socket reaches a handler.
- Every action re-checks membership server-side (RT4) — a socket's room list is routing, not
  authorization.
- All inbound payloads parse through shared Zod schemas with size caps before any service call.
- Rate limits per IP (connect), per user (send), per room (fan-out amplification).
- Provider keys are server-only, never returned by any endpoint, redacted from logs.
- Message text renders as text; no HTML path exists.
- Translation is **not** confidentiality: plaintext leaves for a third-party processor. Disclosed.

---

## 10. Why not the alternatives

| Alternative | Why rejected |
|-------------|--------------|
| `ws` instead of Socket.IO | We need rooms, acks, reconnection, and a maintained Redis adapter; rebuilding is a week |
| Translate in the browser | Key exposure, no cross-user cache, CORS, uncontrollable cost |
| Translate on read (when scrolled) | Multiplies cost by readers × languages; breaks "instant" |
| Store only translations | Cannot re-translate, cannot show the original, destroys trust |
| One translation per recipient | Cost scales with people, not languages — exactly what a character-billed API punishes |
| Microservices for translation | A network hop and a deploy for ~200 ms of I/O |
| Kafka/queue for messages | Postgres + `seq` suffices; a queue adds an ordering problem we do not have |
| Socket.IO cluster adapter | Single-host only; we want the multi-node story to be real |

---

## 11. Extensibility seams (Phase 6 attaches here)

| Seam | Already in place | Extension |
|------|------------------|-----------|
| Provider | `TranslationProvider` + chain | Third provider, per-room preference |
| Cache | `tr:v1:` namespace | Bump to `v2` on model change; add glossary hash to the key |
| Delivery | `message:translated` | Streaming partial translations |
| Storage | `messages.metadata jsonb` | Sentiment, moderation flags, receipts |
| Auth | Claims `sub`, `lang` | OAuth, workspace tenancy |
| Presence | Redis TTL keys | Durable presence + `last_seen` |
