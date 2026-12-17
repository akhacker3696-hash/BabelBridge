# 07 — Data Model

**Status:** Frozen at P1 exit (schema), extensible additively after.
Postgres owns truth. Redis owns speed and coordination. Nothing a user would miss may live only in
Redis.

---

## 1. Ownership rules

| Store | Owns | Never |
|-------|------|-------|
| Postgres | Users, rooms, memberships, message originals, translation rows | Ephemeral counters, presence |
| Redis | Adapter pub/sub, presence, typing, translation cache, rate limits, budgets, `seq` counters | The only copy of a message |
| Client memory | Session token, current view, optimistic queue | Anything that must survive reload |

---

## 2. Prisma schema (target)

```prisma
// apps/server/prisma/schema.prisma
generator client { provider = "prisma-client-js" }
datasource db { provider = "postgresql"; url = env("DATABASE_URL") }

model User {
  id           String   @id @default(uuid()) @db.Uuid
  displayName  String   @db.VarChar(40)
  language     String   @db.VarChar(10)          // canonical code from packages/shared
  isGuest      Boolean  @default(true)
  createdAt    DateTime @default(now()) @map("created_at")
  lastSeenAt   DateTime @default(now()) @map("last_seen_at")

  memberships  RoomMember[]
  messages     Message[]
  ownedRooms   Room[]          // opposite side of Room.owner; Prisma rejects the schema without it

  @@index([createdAt])
  @@map("users")
}

model Room {
  id              String   @id @default(uuid()) @db.Uuid
  name            String   @db.VarChar(80)
  code            String   @unique @db.VarChar(12)   // join code, uppercase, unambiguous alphabet
  defaultLanguage String   @db.VarChar(10) @map("default_language")
  ownerId         String   @db.Uuid @map("owner_id")
  provider        String   @default("default") @db.VarChar(16)  // 6.6: 'default' or a vendor
  createdAt       DateTime @default(now()) @map("created_at")
  archivedAt      DateTime? @map("archived_at")

  owner       User         @relation(fields: [ownerId], references: [id], onDelete: Cascade)
  members     RoomMember[]
  messages    Message[]

  @@index([createdAt])
  @@map("rooms")
}

model RoomMember {
  roomId      String   @db.Uuid @map("room_id")
  userId      String   @db.Uuid @map("user_id")
  role        MemberRole @default(member)
  joinedAt    DateTime @default(now()) @map("joined_at")
  lastReadSeq BigInt   @default(0) @map("last_read_seq")   // FR-36, monotonic
  mutedAt     DateTime? @map("muted_at")                   // FR-46: null means they may speak

  room      Room     @relation(fields: [roomId], references: [id], onDelete: Cascade)
  user      User     @relation(fields: [userId], references: [id], onDelete: Cascade)

  @@id([roomId, userId])
  @@index([userId])
  @@map("room_members")
}

enum MemberRole { owner member }

model Message {
  id                 String   @id @default(uuid()) @db.Uuid
  roomId             String   @db.Uuid @map("room_id")
  authorId           String   @db.Uuid @map("author_id")
  clientId           String   @db.Uuid @map("client_id")     // idempotency key from the client
  seq                BigInt                                    // per-room monotonic, from Redis INCR
  text               String   @db.Text                         // author's text; replaced only by the author (6.4)
  detectedSourceLang String?  @db.VarChar(10) @map("detected_source_lang")
  metadata           Json     @default("{}")
  createdAt          DateTime @default(now()) @map("created_at")

  room         Room                  @relation(fields: [roomId], references: [id], onDelete: Cascade)
  author       User                  @relation(fields: [authorId], references: [id], onDelete: Cascade)
  translations MessageTranslation[]

  @@unique([authorId, clientId])          // hard idempotency backstop (see §3.1)
  @@unique([roomId, seq])
  @@index([roomId, seq(sort: Desc)])      // history pagination
  @@map("messages")
}

// Phase 6.5 — one flag per member per message (FR-45). A repeat flag is the same row.
model MessageReport {
  messageId  String   @map("message_id") @db.Uuid
  reporterId String   @map("reporter_id") @db.Uuid
  reason     String   @db.VarChar(16)
  createdAt  DateTime @default(now()) @map("created_at")

  message  Message @relation(fields: [messageId], references: [id], onDelete: Cascade)
  reporter User    @relation(fields: [reporterId], references: [id], onDelete: Cascade)

  @@id([messageId, reporterId])
  @@index([reporterId])
  @@map("message_reports")
}

// Phase 6.6 — one reader's flag that a translation is wrong. The translation stays as
// stored; the owner decides whether to act, usually by adding a glossary term.
model TranslationReport {
  messageId  String   @db.Uuid @map("message_id")
  targetLang String   @db.VarChar(10) @map("target_lang")
  reporterId String   @db.Uuid @map("reporter_id")
  createdAt  DateTime @default(now()) @map("created_at")

  message  Message @relation(fields: [messageId], references: [id], onDelete: Cascade)
  reporter User    @relation(fields: [reporterId], references: [id], onDelete: Cascade)

  @@id([messageId, targetLang, reporterId])
  @@index([reporterId])
  @@map("translation_reports")
}

// Phase 6.2 — the room's own terms, masked before translation (FR-44).
model RoomGlossaryTerm {
  roomId    String   @map("room_id") @db.Uuid
  term      String   @db.VarChar(60)
  createdAt DateTime @default(now()) @map("created_at")

  room Room @relation(fields: [roomId], references: [id], onDelete: Cascade)

  @@id([roomId, term])
  @@map("room_glossary_terms")
}

// Phase 6.4 gap: one row per replaced version, so an edit hides nothing.
model MessageEdit {
  id         String   @id @default(uuid()) @db.Uuid
  messageId  String   @map("message_id") @db.Uuid
  text       String   @db.Text
  editedAt   DateTime @map("edited_at")

  message    Message  @relation(fields: [messageId], references: [id], onDelete: Cascade)

  @@index([messageId, editedAt])   // oldest first, per message
  @@map("message_edits")
}

model MessageTranslation {
  messageId  String   @db.Uuid @map("message_id")
  targetLang String   @db.VarChar(10) @map("target_lang")
  text       String   @db.Text
  provider   String   @db.VarChar(16)          // 'deepl' | 'fake'
  status     String   @db.VarChar(20)          // 'translated' | 'fallback'
  createdAt  DateTime @default(now()) @map("created_at")

  message    Message  @relation(fields: [messageId], references: [id], onDelete: Cascade)

  @@id([messageId, targetLang])
  @@map("message_translations")
}
```

### 2.1 Notes on the schema

- `Message.text` is the author's text. A translation never writes it (G4); only the author may
  replace it, through `message:edit`, which sets `edited_at` (6.4). There is no `translatedText`
  column. Translations are derived rows and can be regenerated — and an edit **deletes** the
  translations of the old text so the re-fan-out can store fresh ones.
- **`Message.detectedSourceLang` is the message's source language**, set at send to the sender's
  language — the language the fan-out translates from. `message:edit` reuses it, so changing a
  profile language never changes how an older message is translated (6.4, 2026-12-15). Rows written
  before that date keep `null`; the edit path then falls back to the editor's session language.
- `@@unique([authorId, clientId])` is the durability backstop for idempotency: even if the Redis key
  is lost (restart without persistence), the insert fails with a unique violation and the service
  returns the existing row.
- `seq` is `BigInt` and comes from Redis `INCR` **before** the insert. If the insert fails, the number
  is burned; that is intentional and cheap.
- `metadata` is `jsonb` for forward-compatible extras (moderation flags, client hints) without
  migrations.
- Cascades: deleting a room deletes members, messages, and translations. Deleting a user deletes
  their messages — acceptable for this cycle.
- **Author delete is a hard delete (6.4).** `DELETE FROM messages WHERE id = ? AND author_id = ?`
  removes the row and, by cascade, its translations. The `seq` is not reused and no tombstone is
  written, so no schema change was needed. Two costs, both accepted: the unread badge can overstate
  by one per deleted message (`MAX(seq) - lastReadSeq`), and a `MAX(seq)` read can fall below the
  Redis counter — harmless, because the next `INCR` still yields a fresh number and `ensureSeq()`
  reseeds from `MAX(seq)` only when the counter is missing.
- `MessageTranslation` is a cache-of-record for cold starts; the Redis cache is the hot path. It
  exists so a reload after cache expiry is not a burst of provider calls.

### 2.2 Why not store one row per recipient

Recipients change, languages repeat, and per-recipient rows make history queries and cache reuse
pathological. We store `(message, targetLang)`, which is exactly the fan-out unit (FR-24).

---

## 3. Ordering and idempotency mechanics

### 3.1 Send path order (must not be reordered)

```
1. validate payload (zod)
2. membership check (cached ≤30s on this path only)
3. SETNX idem:{userId}:{clientId} messageId EX 86400
   └ hit ⇒ load existing message, ack {duplicate:true}, stop
4. seq = INCR seq:room:{roomId}
5. INSERT message (unique(authorId, clientId), unique(roomId, seq))
   └ unique violation ⇒ read the existing row, ack {duplicate:true}, stop
6. ack {messageId, seq, serverAt}
7. broadcast message:new
8. translation job (async, outside the ack path)
```

Step 4 before step 5 is deliberate: two concurrent inserts of the same `clientId` get different
`seq` values, and the loser's unique violation leaves a gap. Gaps are legal; duplicates are not.

### 3.2 `seq` counter lifecycle

- `seq:room:{roomId}` is created on the first message with `INCR`.
- It is **never** deleted while the room exists. If it is lost (Redis flush), the system must
  reseed: `SET seq:room:{id} (SELECT COALESCE(MAX(seq),0) FROM messages WHERE room_id=$1)` at boot or
  on first use when the key is absent. Implement as `ensureSeq(roomId)` — a `SETNX`-guarded reseed.
- Without the reseed, a Redis flush silently causes duplicate `seq` values and a unique violation on
  every send. This is the one Redis loss that is recoverable, so make it recoverable.

---

## 4. Redis key registry

Namespace prefix `bb:` in shared deployments to avoid collisions.

| Key | Type | TTL | Written by | Purpose |
|-----|------|-----|-----------|---------|
| `seq:room:{roomId}` | string (int) | none | message service | Per-room ordering |
| `idem:{userId}:{clientId}` | string (messageId) | 24 h | message service | Idempotency fast path |
| `acl:{userId}:{roomId}` | string `1` | 30 s | room service | Membership cache (send path only) |
| `presence:room:{roomId}:{userId}` | string (socketId) | 30 s | presence | Online list; TTL = disconnect |
| `typing:{roomId}:{userId}` | string `1` | 3 s | presence | Typing indicator |
| `tr:v1:{provider}:{src}:{tgt}:{sha256}` | string (JSON) | 30 d | translation | Translation cache |
| `tr:lock:{messageId}:{tgt}` | string `1` | 10 s | translation | Coalesce concurrent calls |
| `usage:user:{userId}:{YYYY-MM}` | string (int) | 40 d | budget | Monthly char cap |
| `usage:global:{YYYY-MM-DD}` | string (int) | 40 d | budget | Daily hard cap |
| `usage:warn:{userId}` | string `1` | 1 h | budget | One `usage:warning` per user per hour |
| `rl:{scope}:{id}` | string (int) | window | rate limiter | Counters |
| `provider:fail:{name}` | string (int) | 60 s | breaker | Consecutive failure count |
| `provider:open:{name}` | string `1` | 30 s | breaker | Breaker open flag |

Rules:

- Every key with a TTL must have it set **atomically** with the write (`SET ... EX`, `SETEX`, or a
  pipeline). A key without a TTL is a memory leak with a schedule.
- Cache values are JSON with an explicit `v` field so a schema change can be detected and ignored
  rather than crashing on parse.
- `tr:v1:` includes the provider name. DeepL is the only real provider since ADR-020 (2026-12-16);
  the prefix stays so a cached row can never be mistaken for another vendor's text.
- Never cache a failure. Negative caching hides a recovering provider and burns nothing but trust.

### 4.1 Cache value shape

```json
{ "v": 1, "text": "おはようございます！", "detectedSourceLang": "pt", "provider": "deepl", "billedChars": 31 }
```

A parse failure or `v !== 1` is treated as a miss (and logged at `warn`, throttled).

A long message (240+ characters) is translated sentence group by sentence group (FR-48), so its
cache entries are keyed by each group's text, not by the whole message. A repeated long message is
therefore still free: every group hits its own key. The history row stays the whole message.

The key's digest is `sha256(text)`. When the room has a glossary, the digest is
`sha256(text \u0000 term1 \u0000 term2 …)` with the terms sorted (Phase 6.2): the same text under
a different list is a different translation, and a room with no terms keeps the exact key it
had before, so an upgrade does not orphan the cache.

---

## 5. Retention and lifecycle

| Data | Retention | Mechanism |
|------|-----------|-----------|
| Reports | With the message | `message_reports.message_id` cascades on message delete |
| Glossary terms | With the room | `room_glossary_terms.room_id` cascades on room delete |
| Translation flags | With the message | `translation_reports.message_id` cascades on message delete; an edit removes them with the translations they describe |
| Messages | `MESSAGE_RETENTION_DAYS` (default 30) | Daily job (`services/retention.ts`): `DELETE … WHERE created_at < cutoff LIMIT 5 000`, repeated until a short batch; translations, edits, reports and translation flags cascade |
| Translations | Tied to message (cascade) + 30 d Redis TTL | Cascade + TTL |
| Empty rooms | 7 days after `archivedAt` | Job archives rooms with no messages in 7 d, deletes 30 d after `archivedAt`; the delete removes memberships, messages and glossary terms by cascade |
| Guest users | 30 days after `lastSeenAt`, no messages | Job |
| Rate-limit keys | Window | TTL |
| Budget counters | 40 days | TTL (keeps last month readable in `/healthz`) |

- The retention job runs in the server process behind `ENABLE_RETENTION_JOB=true`. It runs
  once at boot and then every 24 h; a running pass is never overlapped. It is safe on one
  instance. Two instances need the Redis lock `job:retention` (`SET NX EX 3600`), which is
  not implemented; enable the job on exactly one instance.
- Deletion batches, never one giant transaction: a long lock on `messages` stalls the chat.
  The batch loop stops when a pass returns fewer than 5 000 rows.
- A guest who ever wrote a message is kept, even when idle: deleting the user would cascade
  into history other members still read. `lastSeenAt` is set when the guest is created and
  is not refreshed by activity in this build, so the 30-day guest rule effectively means
  "30 days after joining, with no messages".

---

## 6. Query patterns (performance contract)

| Query | Index used | Cost target |
|-------|-----------|-------------|
| Last 50 messages of a room | `(room_id, seq desc)` | ≤ 5 ms |
| Page before a `seq` | `(room_id, seq desc)` | ≤ 5 ms |
| Membership check | `room_members` PK `(room_id, user_id)` | ≤ 1 ms |
| Read marker write | `room_members` PK + `last_read_seq <` condition | ≤ 1 ms, one statement |
| Unread count per room | `(room_id, seq desc)` first row, or `MAX(seq)` | ≤ 1 ms per room; never `COUNT(*)` |
| Idempotency lookup | unique `(author_id, client_id)` | ≤ 1 ms |
| Room list for a user | `room_members(user_id)` | ≤ 5 ms |

Anti-patterns that fail review:

- `OFFSET` pagination past page 1 (scan cost grows linearly).
- `SELECT *` in list endpoints — select the columns the contract names.
- N+1 for members: use `include` or a single join.
- Counting messages per room on every room-list load (`COUNT(*)` over a big table); use a cached
  counter or omit the count.

---

## 7. Migrations

- Prisma Migrate only. Hand-written SQL is a migration file, reviewed like code.
- Migrations are **forward-only** in production. Rollback = restore from backup or a new forward
  migration. Write down which one applies before deploying.
- Every migration must be safe on a live table:
  - Adding a nullable column: fine.
  - Adding a non-null column with a default: fine on PG 11+ (no rewrite for constant defaults).
  - Renaming: add new → backfill → dual-write → drop old, across releases.
  - Adding an index on a large table: `CREATE INDEX CONCURRENTLY` (raw migration), never in a
    transaction with other DDL.
- `prisma migrate dev` locally; `prisma migrate deploy` in CI/deploy. Never `db push` outside a
  throwaway local database.
- `0003_accounts` (ADR-018) and `0004_message_edit`/`0005_account_recovery` are additive: new nullable
  columns and two tables, no backfill.

---

## 8. Seed data for demo and tests

`apps/server/prisma/seed.ts` creates:

| Entity | Detail |
|--------|--------|
| Users | Mira (pt-BR), Kenji (ja), Ana (pt-BR), Dev (en), Sam (de) |
| Room | `Design sync`, code `DEMO2026`, owner Mira |
| Messages | ~12 alternating PT/JA/EN, one long message (1 800 chars), one with code fences, one with an emoji-only body |
| State | No translations pre-seeded — the first demo run exercises the real provider and the cache |

Seed must be idempotent (`upsert` by deterministic IDs) so it can run twice without duplicates.
Never seed production.

---

## 8.1 Accounts schema (Phase 6.3, ADR-018) — **implemented**

Migration `0003_accounts/migration.sql`, mirrored in `schema.prisma`. Additive and nullable, so it
is safe on a live table with existing guests.

```prisma
model User {
  // …existing columns…
  handle          String?   @unique @db.VarChar(32)  // lowercase; null while a guest
  passphraseHash  String?   @map("passphrase_hash") @db.VarChar(255)
  sessions        Session[]
}

model Session {
  id         String    @id @default(uuid()) @db.Uuid
  userId     String    @map("user_id") @db.Uuid
  createdAt  DateTime  @default(now()) @map("created_at")
  expiresAt  DateTime  @map("expires_at")   // 7 days, matches the JWT `exp`
  revokedAt  DateTime? @map("revoked_at")

  user User @relation(fields: [userId], references: [id], onDelete: Cascade)

  @@index([userId, revokedAt])
  @@map("sessions")
}
```

Decisions behind the shape:

- **Additive only.** Every new column is nullable; the migration changes no existing row.
- **No email column.** A magic link needs one; the passphrase path does not.
- **The handle is the login id**, stored lowercase and unique. `displayName` stays free text and is
  what other members see, so changing your name never breaks sign-in.
- **No refresh token, so no `token_hash`.** The 7-day JWT is the only credential; its `sid` claim is
  the `sessions.id`. A stolen database reveals no token, and a stolen token dies at sign-out.
- **Revocation beats expiry.** `isSessionActive` reads the row by id and requires `revoked_at IS NULL AND expires_at > now()`;
  `expires_at` is the backstop. No cleanup job yet — rows are small.
- **`passphrase_hash`** is `scrypt$N$r$p$salt$hash` from `node:crypto`; parameters travel with the
  hash so the cost can rise without invalidating old rows. ~60–100 ms per verify.
- **Credentials are set on a `users` row that already exists** — created by sign-up, or the guest
  row claimed with "Keep this room" — so nothing about rooms, members or read markers changes when
  an account appears.

- **`recovery_code_hash`** (migration `0005_account_recovery`, additive and nullable) is one scrypt
  hash in the same format as `passphrase_hash`. The code itself is 16 Crockford base32 characters
  (80 bits), shown once at sign-up/claim and replaced on every recovery, so a code is single use.
  The hash covers the **normalized** code, so case and dashes do not matter on input.

Deferred, with the shape they need (see ADR-018): magic-link `email` + token table, per-session
revocation, and a daily delete of expired `sessions`.

Environment additions needed: **none**.

---

## 9. Backup and recovery

| Environment | Backup | RPO | RTO |
|-------------|--------|-----|-----|
| Local | none (recreate from seed) | — | 2 min |
| Demo/deployed | daily `pg_dump` to object storage (if available), else provider PITR | 24 h | 30 min |

- Redis is **not** backed up: it holds caches, counters, and coordination. The only recovery that
  matters is `ensureSeq()` (§3.2) and accepting that budgets/presence reset.
- Document the restore command in the runbook section of [09-DEVOPS](./09-DEVOPS.md) before the demo,
  not during it.

---

## 10. Data-model invariants (assert in tests)

1. One `messages` row per `(authorId, clientId)` — never two.
2. `seq` is strictly increasing per room over time; duplicates impossible (`unique(roomId, seq)`).
3. `Message.text` never changes after insert (no update statement in the codebase touches it).
4. Exactly one `MessageTranslation` per `(messageId, targetLang)`.
5. Every `room_members` row references an existing room and user (FK, cascade).
6. No user can be a member of a room that does not exist — enforced by FK, asserted after leave.
7. `usage:*` counters are monotonically non-decreasing within their window.
8. `room_members.last_read_seq` never decreases, and never exceeds `MAX(seq)` in that room (FR-36).
