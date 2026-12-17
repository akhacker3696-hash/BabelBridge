# 05 — Security

**Status:** Binding · **Threat model reviewed at:** P4 exit · **Owner:** whoever signs §9

Read this before writing the socket layer. Risk concentrates in three places: a persistent
connection, a paid third-party API behind it, and user-generated text rendered in a browser.

---

## 1. Assets and trust boundaries

| # | Asset | Impact if lost |
|---|-------|----------------|
| A1 | DeepL credentials | Direct financial loss, service shutdown |
| A2 | Message plaintext | Privacy breach; the core promise |
| A3 | Session tokens | Impersonation |
| A4 | Room contents / membership | Private conversation disclosure |
| A5 | Provider quota | Demo dies, cost overrun |
| A6 | Realtime availability | The product is worthless offline |
| A7 | Display name, language, IP | Small but real PII footprint |

```mermaid
graph TB
    B[Browser / any HTTP client]
    API[Express + Socket.IO]
    PG[(Postgres)]
    RD[(Redis)]
    ENV[Secrets / env]
    MT[DeepL]
    B -->|HTTPS/WSS: TB1| API
    API -->|private net: TB2| PG
    API -->|private net: TB2| RD
    ENV -->|boot only: TB3| API
    API -->|HTTPS + key: TB4| MT
```

- **TB1** is where all validation happens. Nothing crossing it is trusted: not `userId`, `roomId`,
  `lang`, message length, or `Origin`.
- **TB2** assumes a private network. Redis and Postgres are never publicly reachable; Redis has a
  password even in the demo environment.
- **TB3**: secrets exist only in the process env. No endpoint, log, error, or client bundle holds one.
- **TB4**: provider responses are untrusted — a confused response must not inject markup (we render
  text), exhaust memory (response cap), or spoof language codes (validated against our table).

---

## 2. What this system does *not* protect

| Not protected | Why | Disclosure |
|---------------|-----|-----------|
| **End-to-end encryption** | Server-side translation needs plaintext on the server | Operators and the MT provider can read messages. Do not market as private chat. |
| Content confidentiality at the provider | Text crosses the boundary under vendor terms | Free tiers may treat data differently from paid. Verify the account setting. |
| Metadata privacy | Membership, timestamps, languages are stored | Retention in [07](./07-DATA-MODEL.md) |
| Hostile room members | Anyone with the code can read the room | Join codes are the access control |

If asked for E2E: this architecture cannot do both. Translation needs plaintext — on the server
(today) or on-device (Phase 6.8).

---

## 3. Threat model (STRIDE)

L/M/H = likelihood/impact.

| ID | STRIDE | Threat | L | I | Controls |
|----|--------|--------|---|---|----------|
| T-01 | Spoofing | Forged JWT (`alg:none`, weak secret, stolen token) | M | H | C-01, C-02, C-03 |
| T-02 | Elevation | Non-member reads/writes a room by guessing `roomId` | H | H | C-04, C-05, C-24 |
| T-03 | Tampering | Client sends `userId`/`roomId`/`seq` and server believes it | M | H | C-04, C-06 |
| T-04 | Info disclosure | XSS via message text steals tokens | M | H | C-07, C-03, C-19 |
| T-05 | Info disclosure | Room enumeration via join-code guessing | M | M | C-05, C-08 |
| T-06 | Info disclosure | Secrets in bundle, logs, errors, git history | M | H | C-09, C-10, C-11 |
| T-07 | Tampering | Unicode abuse: bidi override U+202E, zero-width, combining flood | M | M | C-12 |
| T-08 | DoS | Message flood, 64 KB payloads, socket exhaustion | H | M | C-13, C-08 |
| T-09 | Cost abuse | Translation spam burns quota and money | **H** | **H** | C-15, C-16, C-17 |
| T-10 | DoS | Fan-out amplification: 1 message × 200 langs × 200 members | M | H | C-14, C-13 |
| T-11 | Spoofing | Cross-origin socket hijack, CSRF | M | H | C-18 |
| T-12 | Injection | SQL/command injection via payloads | L | H | C-20 |
| T-13 | Info disclosure | Redis/Postgres exposed on a public port | M | H | C-21 |
| T-14 | Supply chain | Typosquatted/malicious dependency | L | H | C-22 |
| T-15 | Info disclosure | Provider error body echoed to client | M | M | C-10, C-16 |
| T-16 | Tampering | Client-supplied `translatedText` injected into another view | M | H | C-06, C-23 |

---

## 4. Controls

### C-01 Authentication (REST + socket)

- `POST /api/auth/guest` issues an HS256 JWT signed with `JWT_SECRET` (≥ 32 random bytes), claims
  `{sub, name, lang, isGuest, iat, exp}`, 24 h expiry. No refresh token this cycle.
- Socket: `io.use()` reads `handshake.auth.token`, verifies, sets `socket.data.user`, else
  `next(new Error('AUTH_REQUIRED'))` with a machine-readable reason (`AUTH_REQUIRED`,
  `AUTH_EXPIRED`, `AUTH_INVALID`).
- Boot refuses if `JWT_SECRET` is missing, short, or equals the example value.
- The token lives **in memory** in the SPA (module variable in `lib/socket.ts`), never `localStorage`.
  Reload = re-join (FR-02) — cheaper than the XSS blast radius. Accounts do not change this: a
  reload asks for the passphrase again; the rooms and read markers are on the server.
- **Recovery codes (P6 6.3 follow-up).** One code per account, 80 bits from `randomBytes`, shown
  once and stored only as a scrypt hash. `/api/auth/recover` answers `AUTH_BAD_CREDENTIALS` for a
  wrong code and an unknown handle alike, runs one `scrypt` either way, replaces both secrets and
  revokes every session. A used code is dead. Recovery is capped at 5 attempts per 15 minutes per
  IP (`rl:recover:{ip}`), so the code's 80 bits are not the only thing between a guesser and an
  account.
- **Accounts (P6 6.3, ADR-018).** The passphrase is stored only as `scrypt$N$r$p$salt$hash`
  (`node:crypto`, N=16384/r=8/p=1, 64-byte key, 16-byte random salt, compared with
  `timingSafeEqual`). Sign-in always runs one `scrypt` — against a dummy hash when the handle is
  unknown — and answers `AUTH_BAD_CREDENTIALS` for both failures, so neither timing nor the error
  tells an attacker which handles exist. Sign-up and sign-in share the `auth` rate-limit scope.
  The handle and passphrase are never logged; a failed sign-in logs the attempted handle only.
- **Revocable account sessions.** An account token carries `sid` (a `sessions.id`) and lives 7 days.
  Every verify checks the row: `revoked_at IS NULL`, `expires_at > now()`, and `user_id = token.sub`
  — so a token whose signature is valid but whose session was revoked by sign-out is refused with
  `SESSION_REVOKED`. A token with `sid` fails closed if no session checker is configured. Guest
  tokens stay stateless (ADR-005) and expire on their own.

### C-02 Token hardening

- `jwt.verify(token, secret, { algorithms: ['HS256'] })`. Never accept `none`.
- Verify `exp`, `iat` (not in the future), and `sub` presence.
- Never trust a `role` or `lang` claim for authorization; re-read from the DB where it matters (RT4).

### C-03 Session hygiene

- No history, tokens, or user records in `localStorage`/`sessionStorage`.
- `Cache-Control: no-store` on `/api/auth/*` and all personalized responses.
- Logout/expiry: disconnect socket, clear store, drop queued messages.

### C-04 Server-derived identity and membership

- `userId` comes **only** from the verified token. A `userId` in a payload is rejected by the strict
  schema (a client sending one is confused or attacking).
- Membership check on every event and route: `EXISTS room_members(user_id, room_id)`.
- Cached in Redis ≤ 30 s (`acl:{userId}:{roomId}`) **only** on the send path, invalidated on leave.
  History reads always hit the DB.

### C-05 Room access

- Join code ≥ 8 chars from a 32-char unambiguous alphabet (~40 bits), rotatable (FR-10).
- Join attempts rate limited per IP (C-08). For authenticated reads, answer `ROOM_NOT_FOUND` and
  `FORBIDDEN` identically enough not to build a code oracle; return the specific code only to a
  member.
- `GET /api/rooms/:id/messages` requires membership; `roomId` alone is never sufficient.

### C-06 Payload validation

Every event and route parses a shared Zod schema:

- `text`: 1–2000 chars, trimmed non-empty, no control chars except `\n`/`\t`, no `U+0000`.
- `clientId`: UUID v4, required.
- `lang`/`targetLang`: must exist in the server language table — never forward an arbitrary string to
  the provider.
- `sinceSeq`: non-negative integer, capped.
- `.strict()`: unknown keys are an error, so `userId`, `seq`, `translatedText`, `role` cannot be
  smuggled in.
- Reject before any I/O. A rejected payload never reaches the DB or the provider.

### C-07 Output encoding (XSS)

- Render as text: `{text}` with `white-space: pre-wrap; overflow-wrap: anywhere`.
- No `dangerouslySetInnerHTML` in the repo (lint-enforced).
- No auto-linking this cycle. If added: `rel="noopener noreferrer nofollow"`, `http(s)` only.
- Provider output is text too — never HTML, never into an attribute.

### C-08 Rate limiting

In-process sliding-window counters keyed by identity + window (ADR-015: per node until the Redis
adapter lands). Per-IP keys use the socket address, or the address appended by the outermost trusted
proxy when `TRUST_PROXY` sets the hop count; `X-Forwarded-For` is ignored when it is `0` (default),
so a direct client cannot spoof a fresh allowance. On limit: `RATE_LIMITED` + `retryAfterMs`. Never
expose global counters. Table in §5.

### C-09 Secret management

- Env only: `JWT_SECRET`, `DEEPL_API_KEY`, `GOOGLE_APPLICATION_CREDENTIALS_JSON`,
  `DATABASE_URL`, `REDIS_URL`, `APP_ORIGIN`.
- `.env` gitignored; `.env.example` has placeholders; boot validates shape.
- Keys never logged (dev may print `set (…last4)`), never in a URL query (leaks via logs/Referer),
  never in errors, never to the client.

### C-10 Error responses

One shape: `{ error: { code, message, requestId } }`. Provider bodies, SQL, stacks, key fragments stay
server-side. `message` is written by us, never assembled from provider text.

### C-11 Log redaction

- Log `textLength` and `textHash`, never `text`/`translatedText`.
- Redact `authorization`, `cookie`, `x-api-key` in the request logger.
- Truncate IPs to /24 (v4) or /64 (v6) in logs; full IP only inside rate-limit keys.
- Canary test: send `SENTINEL-LEAK-CANARY-9931`, assert it never appears in captured logs.

### C-12 Unicode and display integrity

- NFC normalize, then strip `U+202A–202E`, `U+2066–2069` (bidi), `U+200B–200D` (zero-width),
  `U+FEFF`. Reject if the result is empty.
- Cap combining-mark ratio to stop zalgo layout attacks.
- `dir="auto"` per bubble, which is what applies the plaintext bidi algorithm; no `unicode-bidi` is set by hand. App chrome direction is independent (NFR-09).
- Do not hand-escape HTML — text rendering is the control. Manual escaping is where bugs live.

### C-13 Connection and payload limits

- `maxHttpBufferSize: 32 * 1024` (reject oversized frames at the transport).
- Max 5 sockets per user; oldest disconnected.
- Per-IP connect: 10/min (burst 20).
- Per-user send: 10 messages / 10 s.
- Per-room inbound: 60 messages/min across all members.

### C-14 Fan-out and cost limits

- `MAX_FANOUT_LANGS = 5` per message (FR-24).
- Eager translation only for **online** members; history lazy.
- `usage:user:*` and `usage:global:*` hard budgets.
- Provider concurrency 20/node, timeout 2.5 s.
- One in-flight translation per `(messageId, targetLang)`; coalesce duplicates with a `SETNX` lock so
  a flood cannot multiply calls for the same text.

### C-15 Budget enforcement

- Monthly per-user cap and daily global cap, checked **before** the call, incremented **after**
  success.
- Guests capped lower (`BUDGET_GUEST_MONTHLY_CHARS = 20000`).
- At cap: degrade to original; never fail the message.
- `warn` at 80 %. A sudden 10× spike in `billedChars/min` is an incident, not a metric.

### C-16 Provider call hardening

- `AbortSignal.timeout(2500)`; no unbounded `fetch`.
- Response size cap (1 MB) before `.json()`.
- Validate the response shape with Zod; malformed ⇒ `PROVIDER_UNAVAILABLE`, not a crash.
- Breaker per provider; open ⇒ skip straight to fallback.
- Text only in a POST body, never a URL.

### C-17 Idempotency as abuse control

`SETNX idem:{userId}:{clientId}` before persistence prevents a replay loop from creating rows,
broadcasts, or translations. Correctness (FR-15) and cost control in one.

### C-18 Origin and cross-site controls

- Socket.IO `cors.origin` = explicit allowlist (`APP_ORIGIN` + `http://localhost:5173` in dev), never `*`. `allowRequest` rejects a foreign `Origin`; a request with no `Origin` header (non-browser client) still needs a valid token. Set `TRUST_PROXY` to the number of reverse-proxy hops so per-IP limits key on the real client address.
- Express CORS: same allowlist, `credentials: false` (bearer header, not cookie).
- No cookie auth ⇒ no CSRF surface. If cookies are added, `SameSite` + double-submit in the same PR.

### C-19 Headers / CSP

```
Content-Security-Policy: default-src 'self'; connect-src 'self' wss://<host> https://<host>;
  img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; base-uri 'none';
  frame-ancestors 'none'; form-action 'self'; object-src 'none'
Strict-Transport-Security: max-age=31536000; includeSubDomains
X-Content-Type-Options: nosniff
Referrer-Policy: strict-origin-when-cross-origin
Permissions-Policy: camera=(), microphone=(), geolocation=()
```

`'unsafe-inline'` for styles is a Vite/Tailwind compromise; document it, prefer a nonce if cheap.
Never `'unsafe-eval'`.

### C-20 Injection prevention

- Prisma everywhere. `$queryRaw` only with tagged-template params, with a comment on why Prisma
  cannot express it.
- No `child_process` anywhere in the server.
- No dynamic `require`/`import()` with a user-controlled path.

### C-21 Infrastructure exposure

- Postgres/Redis on the private network only; not published in production compose.
- Redis `requirepass` set, including the demo environment.
- Managed services: TLS + auth on; never disable certificate verification to "make it work".
- App DB role is not `SUPERUSER`; migrations use a separate role.

### C-22 Supply chain

- Lockfile committed; CI uses frozen-lockfile install.
- `npm audit --omit=dev` at each phase exit; high/critical blocks unless accepted in the register.
- Only the dependency list in [02-RULES §2](./02-RULES.md). No postinstall-binary packages.
- Inspect any package whose name is one character off a popular one.

### C-23 Degradation without lying

`translation.status ∈ {translated, cached, same, fallback, failed, budget_exhausted}`, and the UI has
copy for each. A user who cannot tell whether text is translated cannot trust the product.

### C-24 Authorization matrix (must pass before P4 exit)

| Principal | `POST /rooms` | `GET /rooms/:id/messages` | send (member room) | send (foreign room) | join (foreign) |
|-----------|--------------|---------------------------|--------------------|---------------------|----------------|
| No token | 401 | 401 | handshake rejected | handshake rejected | handshake rejected |
| Expired token | 401 | 401 | `AUTH_EXPIRED` | `AUTH_EXPIRED` | `AUTH_EXPIRED` |
| Valid, non-member | 201 | 403 | 403 | `FORBIDDEN` | `FORBIDDEN` |
| Valid, member | 201 | 200 | ok | n/a | n/a |
| Valid, just left | 201 | 403 | `FORBIDDEN` | `FORBIDDEN` | `FORBIDDEN` |

---

## 5. Rate limits

| Scope | Key | Limit | Window | On exceed |
|-------|-----|-------|--------|-----------|
| Socket connect | `rl:conn:{ip}` | 10 | 60 s | handshake `RATE_LIMITED` |
| Guest auth | `rl:auth:{ip}` | 10 | 60 s | 429 |
| Account recovery | `rl:recover:{ip}` | 5 | 900 s | 429 |
| Room create | `rl:room:{userId}` | 5 | 3600 s | 429 |
| Join attempt | `rl:join:{ip}` | 20 | 60 s | `RATE_LIMITED` (identical for good/bad codes) |
| Message send | `rl:send:{userId}` | 10 | 10 s | `RATE_LIMITED` + `retryAfterMs` |
| Message/room | `rl:roommsg:{roomId}` | 60 | 60 s | `RATE_LIMITED` |
| Manual translate | `rl:tr:{userId}` | 30 | 60 s | `RATE_LIMITED` |
| Typing | coalesced | 1 per 2 s | — | dropped silently, no error |

Limits are validated config values, not scattered magic numbers. Expose them on `/healthz` under
`limits` outside production so tests can assert them.

---

## 6. Privacy and retention

| Data | Where | Retention | Why |
|------|-------|-----------|-----|
| Display name | Postgres | Until deletion | Identity |
| Preferred language | Postgres | Same | Core feature |
| IP | Not stored; hashed rate-limit key | Window | Abuse control |
| Message original | Postgres | 30 days (`MESSAGE_RETENTION_DAYS`) | History |
| Translation | Redis + `message_translations` | 30 days / TTL | Speed |
| JWT | Client memory | 24 h | Session |
| Logs | Stdout → provider | 7 days | Debugging, text-free |

- Deletion: `DELETE /api/me` is Phase 6; until then the operator must be able to purge a room on
  request (`DELETE FROM rooms WHERE id = $1` cascades).
- Provider calls carry text + language codes, **never** user identifiers. Do not add names.
- Free-tier terms may allow training on submitted text. A public deployment should use a paid tier or
  disclose it; record the decision in the README.

---

## 7. Incident response (hackathon scale)

| Situation | First action (≤ 5 min) | Then |
|-----------|------------------------|------|
| Key leaked in a commit | Rotate at the provider, redeploy env | Assume spend; rewrite history only if public |
| Budget spike / abuse | Lower `BUDGET_GLOBAL_DAILY_CHARS` to current usage, redeploy | Identify the user/room from counters, block |
| XSS report | Disable the message-list render path behind a flag, patch | Audit rendering and any link handling |
| Room leak | Rotate the join code (FR-10) | Review membership rows |
| Provider suspended | Enable fallback, verify degradation | Contact provider, check account limits |

There is no on-call. Write down who holds the provider accounts **before** the demo, or the incident
plan is fiction.

---

## 8. Threat-model maintenance

- Every new socket event, REST route, or provider call adds a threat-table row in the same PR.
- Changes to auth, CORS, CSP, or rate limits need reviewer sign-off in the PR description.
- The P4 gate is not "we read the doc"; it is the signed checklist below.

---

## 9. Pre-demo security checklist

```
[x] Boot fails on missing/weak JWT_SECRET, DATABASE_URL, REDIS_URL — 2026-12-16: `test/config.test.ts` ("fails when DATABASE_URL is missing", "fails when REDIS_URL is missing", "rejects a short JWT_SECRET", "rejects a placeholder JWT_SECRET")
[x] JWT verification pins HS256; alg:none rejected (test exists) — 2026-12-16: `apps/server/src/auth/tokens.ts` verifies with `algorithms: ['HS256']`; `test/tokens.test.ts` "rejects an unsigned alg:none token" and "rejects a token signed with another secret"
[x] Socket handshake rejects missing/expired/invalid tokens (test exists) — 2026-12-16: `test/realtime.test.ts` "rejects a missing token with AUTH_REQUIRED" and "rejects an expired token with AUTH_EXPIRED"; `test/authorization-matrix.test.ts` socket principals
[x] Full authorization matrix (C-24) passes, automated — 2026-12-16: `test/authorization-matrix.test.ts` (REST and socket: no token, expired token, non-member, membership revoked); runs in `npm run test:unit`
[x] Every socket event and REST body validated with a .strict() Zod schema — 2026-12-16 by code audit: all 22 object schemas in `packages/shared/src/schemas.ts` end in `.strict()`; `test/schemas.test.ts` rejects a smuggled `userId` and `translatedText`; `test/realtime.test.ts` rejects `userId` on the socket
[x] Oversized frame (>32 KB) rejected at the transport — 2026-12-16: `test/realtime.test.ts` "drops the connection on a frame over 32 KB without running a handler" (a 40 000-character send closes the socket before any ack); `maxHttpBufferSize: 32 * 1024` in `apps/server/src/realtime/server.ts`
[x] Rate limits active and asserted by tests (send, connect, join, translate) — 2026-12-16: `test/rate-limit.test.ts` asserts the auth, recover, join and send caps, plus "refuses the handshake past the per-IP connect cap" and "refuses the translate event past the per-user cap with an ack"
[x] Per-user and global character budgets enforced; degrade path observed manually once — 2026-12-17: automated proof in `test/budget.test.ts` and `test/translation.test.ts`; manual check on the built server served with `APP_ENV=preview`, `PROVIDER=fake`, `BUDGET_GUEST_MONTHLY_CHARS=1`: Mira (en) sent "hello budget", Kenji (ja) saw the original ``hello budget`` marked ``翻訳を停止中`` (translation paused), and the log showed `translation.budget_paused` (scope user, capChars 1) then `translation.resolved` with `status: budget_exhausted`, `provider: null` — no provider call
[x] MAX_FANOUT_LANGS enforced; 6 languages ⇒ ≤5 provider calls (test) — 2026-12-16: `test/translation.test.ts` "never exceeds MAX_FANOUT_LANGS provider calls"
[x] No dangerouslySetInnerHTML in the repo (grep) — 2026-12-16: `npm run lint` → `lint: clean (4 roots, no findings)` (the lint scan forbids it); grep of `apps/server/src`, `apps/web/src`, `packages/shared/src` finds none
[x] Message text rendered as text; bidi/zero-width controls stripped — 2026-12-16: `test/schemas.test.ts` (C-12: bidi overrides and zero-width characters stripped, control characters rejected, combining-mark cap; "rejects a message made only of invisible characters"); React renders message text as text
[x] CSP + HSTS + nosniff + frame-ancestors present (check response headers, not the config) — 2026-12-16: `test/security-headers.test.ts` reads real response headers: CSP has `default-src 'self'`, `script-src 'self'`, `frame-ancestors 'none'`, no `unsafe-eval`; HSTS, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy`, `Permissions-Policy` are present
[x] Socket CORS allowlist rejects a foreign Origin (manual curl test) — 2026-12-16 by automated handshake: `test/realtime.test.ts` "rejects a socket handshake from a foreign Origin". The first run failed: Socket.IO's `cors` option only guards HTTP polling, so a WebSocket upgrade from `https://evil.example` connected. Fixed with `allowRequest` in `apps/server/src/realtime/server.ts`: an `Origin` header must be in `allowedOrigins`, and a client with no `Origin` header still needs a valid token
[x] No secret in the client bundle: grep dist for key prefixes and 'DEEPL' — 2026-12-16, fresh build (`npm --prefix apps/web run build`, exit 0): 0 `DEEPL_API_KEY`, 0 uppercase `DEEPL`, 0 `sk-`, no key value; one `:fx` match is the minified identifier `join:fx`. Lowercase `deepl` appears only in the language table and translator labels
[x] Logs contain no message text (canary test) — 2026-12-16: `test/log-redaction.test.ts` (C-11 canary; message and translation paths; credentials dropped at any depth)
[x] Provider errors mapped to our codes; no provider body in any response — 2026-12-16: `test/deepl.test.ts` (upstream body stays out of `error.message`; transport and abort map to our codes; malformed or oversized answers map to `PROVIDER_UNAVAILABLE`/`PROVIDER_TIMEOUT`). DeepL is the only real provider since ADR-020
[ ] Redis/Postgres not publicly reachable; Redis password set — OPEN (deploy check): repo side proven by `test/config.test.ts` "production datastore exposure (C-21)" (refuses passwordless or local-password Redis and local DB password in production) and `docker-compose.yml` binds 127.0.0.1; the reachability of a deployed host needs a manual check
[x] npm audit --omit=dev clean or accepted in the risk register — 2026-12-16: `bun audit --production` reports 2 high (`ws`, `zod`); both are recorded and accepted with a named action in ADR-017 (`docs/11`) and R-16. No bump without approval
[ ] Graceful shutdown observed: SIGTERM mid-send loses nothing — OPEN: drain logic is unit-tested (`test/shutdown.test.ts`: drains in-flight persistence, deadline, second signal ignored); a live SIGTERM during a send is not recorded. Needs one manual check

Checked by: __________________  Date: __________  Commit: __________
```
