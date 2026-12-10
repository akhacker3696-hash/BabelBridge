# 02 — Engineering Rules

**Status:** Binding · **Applies to:** every file in this repository, human or AI authored.

These rules exist because the project is built fast, partly by AI, by people who will not remember
why something was done. Rules replace memory. When a rule blocks a genuinely better solution,
change the rule in a PR — do not silently break it.

A reviewer may reject a perfect-looking PR for breaking any rule below. Nothing here is stylistic
preference dressed as policy except where marked *(preference)*.

---

## 1. The ten golden rules

| # | Rule | Because |
|---|------|---------|
| G1 | **One source of truth per fact.** Language lists, error codes, payload schemas live in `packages/shared` and are imported, never copied. | Divergence between client and server is the #1 source of "works on my machine" in realtime apps |
| G2 | **Validate at every boundary.** Anything crossing the network is `unknown` until a Zod schema says otherwise. | The socket is an untrusted input surface with a persistent connection |
| G3 | **Translate on the server, never in the browser.** No provider key, no direct provider call from the client. | Key exposure + cost abuse + CORS |
| G4 | **A translation never overwrites the original.** The author may replace the text once (6.4, `edited_at` set); every translation is derived and cached separately. | Trust, auditability, and re-translation with a better provider later |
| G5 | **Every failure has a visible state.** No silent catches, no fake success, no infinite spinners. | FR-35; invisible failure is indistinguishable from a bug |
| G6 | **Idempotency by `clientId`.** A retried send must never create a second message. | Reconnect plus optimistic UI guarantees retries |
| G7 | **Time-box every external call.** Provider calls get explicit timeouts and bounded retries. | One slow provider must not stall a room |
| G8 | **Small PRs, one phase task each.** ≤ 400 changed lines excluding lockfiles and generated code. | Reviewability, cheap rollback |
| G9 | **No secrets in the repo, logs, or client bundle.** Ever. | Non-negotiable; a leaked key ends the demo |
| G10 | **If it is not verified by a command or a click, it is not done.** | "Should work" is how demos die |

---

## 2. Dependency policy

- The stack in [README §3](../README.md) is locked. Adding a dependency requires an ADR entry in
  [11-RISK-AND-DECISIONS](./11-RISK-AND-DECISIONS.md) and lead approval.
- Prefer the platform: `crypto.randomUUID()`, `Intl`, `AbortSignal.timeout()` before a package.
- Never add two libraries that do the same thing (e.g. `axios` **and** `fetch`; `ioredis` **and**
  `redis`). The adapter uses `redis` 4.x; do not mix in `ioredis`.
- Pin exact versions in `package.json` for runtime deps; lockfile committed.
- No dependency with a postinstall script that downloads binaries, unless it is a dev-only tool.
- Run `npm audit --omit=dev` before each phase exit; a high/critical advisory blocks the phase
  unless documented and accepted in the risk register.

**Allowed additions without an ADR:** `date-fns`, `nanoid`, `clsx`, `zod` (already), `vitest`
plugins, `@testing-library/*`, `axe-core`.

**Forbidden:** `moment`, `request`, `node-sass`, `socket.io-client@2`, anything requiring a
browser-global polyfill for Node core modules, any "ai translate" wrapper that hides the provider
contract from us.

---

## 3. Repository and module boundaries

```
packages/shared   ← imported by both apps. Pure: no node builtins, no DOM, no side effects.
apps/server       ← may import shared, prisma, redis. Must not import web.
apps/web          ← may import shared, browser APIs. Must not import server.
```

- Enforce with ESLint `no-restricted-imports` (`apps/web` cannot match `**/server/**`).
- `shared` must remain tree-shakeable and free of `process.env` reads.
- Server layering, top to bottom; **a lower layer never imports an upper one**:

```
http/routes, realtime/handlers   (transport: parse, auth, ack)
        ↓
services                         (business rules, orchestration, no sockets, no req/res)
        ↓
providers, store                 (I/O adapters: DeepL, Google, Prisma, Redis)
```

- A socket handler may not contain business logic. It validates, calls a service, acks.
- `services` must not import `socket.io`. It returns results; the transport emits them.
- One exported function per file that does I/O; the file name says what it does.

---

## 4. TypeScript rules

| Rule | Detail |
|------|--------|
| `strict: true` | Plus `noUncheckedIndexedAccess`, `noImplicitOverride`, `exactOptionalPropertyTypes` |
| **No `any`** | Use `unknown` + a Zod parse, or a correct generic. `// eslint-disable` for `any` needs a justification comment and reviewer approval |
| No `as` casts across a trust boundary | `as` is allowed for narrowing a value you just validated, never to silence a mismatch |
| No non-null assertions (`!`) | Except immediately after an explicit check the compiler cannot see, with a comment |
| Types come from schemas | `type Message = z.infer<typeof MessageSchema>` — never a hand-written duplicate |
| Exhaustive unions | `switch` on a union ends with `assertNever(x)` |
| No enums | `as const` object + union type |
| No `Object`/`Function`/`{}` types | Be specific |
| Explicit return types on exported functions | Cheap documentation; catches accidental widening |
| `readonly` on exported config objects | Config is not mutable state |

`tsc --noEmit` must pass with zero errors at every commit. Warnings are treated as errors in CI.

---

## 5. Naming conventions

| Kind | Convention | Example |
|------|-----------|---------|
| Files (components) | `PascalCase.tsx` | `MessageBubble.tsx` |
| Files (other) | `kebab-case.ts` | `translation-cache.ts` |
| Types/interfaces | `PascalCase`, no `I` prefix | `TranslationResult` |
| Zod schemas | `PascalCase` + `Schema` | `SendMessageSchema` |
| Functions | `camelCase`, verb-first | `resolveFanoutLanguages` |
| Booleans | `is/has/can/should` prefix | `isTranslationCached` |
| Constants | `SCREAMING_SNAKE` | `MAX_MESSAGE_LENGTH` |
| Redis keys | `namespace:entity:id` colon-separated | `presence:room:abc123` |
| Socket events | `domain:action`, past tense for server→client | `message:send` / `message:new` |
| Error codes | `SCREAMING_SNAKE`, stable forever | `MESSAGE_TOO_LONG` |
| DB tables/columns | `snake_case` plural tables | `room_members`, `created_at` |
| CSS | Tailwind utilities; no custom class unless reused 3× | — |

*(preference)* Prefer early returns over nested `if`. Functions ≤ 40 lines, files ≤ 300 lines;
if longer, it is probably two things.

---

## 6. Error handling

- One error type: `AppError` with `code`, `message` (user-safe), `httpStatus`, `details?`,
  and `cause?`. Codes live in `packages/shared/src/errors.ts`.
- **Never** leak provider response bodies, stack traces, SQL, or keys to the client. Log them
  server-side with the correlation id; return the code.
- Every `catch` either (a) maps to `AppError` and rethrows, (b) degrades with a documented fallback,
  or (c) is impossible and asserted. A bare `catch {}` fails review.
- Realtime errors reach the client through the ack: `{ ok: false, error: { code, message } }`,
  and through `system:error` only for errors with no initiating event.
- Unhandled promise rejections: log, do not crash the process on a per-request failure; do crash on
  boot-time config failure (fail fast, fail loud).
- Provider errors are normalized: `PROVIDER_TIMEOUT`, `PROVIDER_RATE_LIMITED`,
  `PROVIDER_UNAVAILABLE`, `PROVIDER_QUOTA_EXCEEDED`. Business code never sees DeepL's JSON shape.

---

## 7. Logging and observability

- Structured JSON only: `{ level, time, msg, requestId?, socketId?, userId?, roomId?, code?, durMs? }`.
- Levels: `error` (needs a human), `warn` (degraded but working), `info` (lifecycle: boot, room
  created, provider switch), `debug` (dev only, off in prod).
- **Never log** message bodies, translations, tokens, emails, IPs in full (truncate to /24 or hash).
  Log `textLength` and `textHash`, never `text`.
- Every socket connection gets a `socketId` in its logs; every HTTP request a `requestId` from
  `X-Request-Id` or generated.
- `console.log` is a lint error in `apps/server/src` and `apps/web/src` (allowed in tests/scripts).
- Track durations with a helper, not `Date.now()` scattered around: `withTiming(name, fn)`.

---

## 8. Realtime (Socket.IO) rules

| # | Rule |
|---|------|
| RT1 | Every client→server event has an ack callback. Fire-and-forget is forbidden. |
| RT2 | Ack shape is always `{ ok: true, data } | { ok: false, error: { code, message } }`. |
| RT3 | Auth happens once, in middleware, before any handler. Handlers assume `socket.data.user`. |
| RT4 | Handlers never trust `socket.data.user.roomId` for authorization; membership is checked against the DB/Redis per action or cached with a short TTL. |
| RT5 | Rooms are named `room:<roomId>`; per-user rooms are `user:<userId>`. Do not invent a third convention. |
| RT6 | Never `io.emit` to everything. Broadcast is room-scoped or user-scoped. |
| RT7 | Ack within 1 s of the event or the client shows a failure. Slow work is queued, not awaited. |
| RT8 | The server dedupes on `clientId` before doing any provider work. |
| RT9 | Ack the send *after* persistence, *before* translation completes (translation arrives as a follow-up event). |
| RT10 | Do not mutate `socket.data` from concurrent handlers without a defined owner. |

Socket lifecycle: `connection` → auth middleware → `room:join` → handlers → `disconnect` (clean up
presence, typing keys, in-flight timers **in `finally`**).

---

## 9. Frontend rules

- One socket instance for the app, created in `lib/socket.ts`, exported. No `io()` inside components.
- Server state (messages, members) lives in one store; do not mirror it into component state.
  Derived values are computed, not stored.
- Optimistic messages carry `clientId` + `status: 'sending' | 'sent' | 'failed'`; reconciliation
  replaces by `clientId`, never by index.
- Never `dangerouslySetInnerHTML`. Message text renders as text with `white-space: pre-wrap`.
  If rich text is ever needed, sanitize with an allowlist — a markdown renderer is not a sanitizer.
- All user-visible copy comes from `i18n/en.json` (NFR-08). No string literals in JSX except
  `aria-hidden` decoration.
- Every interactive element is reachable and operable by keyboard; focus is never stolen by an
  incoming message (NFR-07).
- `useEffect` cleanup must remove listeners; a listener added in an effect without cleanup fails review.
- No `localStorage` for tokens or message history (see [05-SECURITY §6](./05-SECURITY.md)).
- Loading, empty, offline, error, and degraded-translation states are **required** for every
  data-driven surface (see [12-UX-SPEC](./12-UX-SPEC.md)).

---

## 10. Git and commit rules

- Branches: `feat/p2-translation-cache`, `fix/rt-backfill-dupes`, `docs/rules-update`,
  `chore/deps`. Never commit directly to `main` after P0.
- Commits: Conventional Commits — `feat(server): cache translations in redis`,
  `fix(web): clear typing timer on blur`, `docs: freeze api contract`.
- One logical change per commit. Formatting-only commits are separate (`style:`).
- PR body must include: requirement IDs touched, what you ran to verify, and what you did **not**
  verify. "Not verified" is an acceptable, honest answer; silence is not.
- Never force-push a shared branch. Never commit `.env`, keys, dumps, screenshots of real chats.
- `.gitignore` must cover `.env*` (except `.env.example`), `node_modules`, `dist`, `coverage`,
  `*.log`, `.DS_Store`.

---

## 11. Testing rules (minimum)

| Area | Required |
|------|----------|
| Zod schemas | 1 valid + 1 invalid case per schema |
| Translation service | cache hit/miss, same-language short-circuit, timeout → fallback, quota exhaustion |
| Message service | idempotency by `clientId`, ordering/`seq` monotonicity, membership rejection |
| Budget service | increments correctly, blocks at limit, never negative |
| Redis adapter fan-out | 2 instances, one message, no duplicates (integration) |
| Playwright | the single golden path: two contexts, two languages, message arrives translated |
| Security | token-less socket rejected, non-member REST 403, oversized payload rejected |

No test may call the real provider in CI. Use a fake provider adapter and a recorded fixture.
A test that needs the internet is a flaky test.

---

## 12. Definition of Done (copy into every PR)

```
[ ] Requirement IDs listed and each acceptance criterion met
[ ] Types pass:      npm run typecheck
[ ] Lint passes:     npm run lint
[ ] Unit tests pass: npm run test:unit        (+ new tests for new logic)
[ ] Manual check on the golden path (two browsers, two languages) when realtime touched
[ ] No secrets, no any, no console.log, no TODOs without an owner and a phase tag
[ ] Error + loading + empty + offline states handled and visible
[ ] Logs include correlation id; no message text logged
[ ] Docs updated if a contract, env var, or phase changed (contract change = same PR)
[ ] Status board in README updated if a phase moved
[ ] Rollback story stated (revert commit is enough, or why not)
```

---

## 13. Rules for AI-generated code

AI writes most of this repo. These rules make that safe rather than fast-and-fragile.

| # | Rule |
|---|------|
| AI1 | **Verify APIs against the installed version**, not memory. If unsure of a signature, read `node_modules/<pkg>/dist/*.d.ts` or the linked docs. Do not invent options. |
| AI2 | No dependency may be added to satisfy a hallucinated import. Check `package.json` first. |
| AI3 | Never silence the compiler or linter to make a check pass (`any`, `@ts-ignore`, `eslint-disable`, test skips). Fix the cause; if the rule is genuinely wrong, change the rule in a separate PR. |
| AI4 | Generated code must be read before it is committed. Unread code is unreviewed code. |
| AI5 | One task per prompt, one phase per session. Broad "build the app" prompts produce plausible architecture you did not choose. |
| AI6 | Any change to a file outside the task's stated blast radius must be called out explicitly in the final message. |
| AI7 | The agent must say what it did **not** verify. An unverified success claim is a defect. |
| AI8 | Copying a snippet from a blog requires checking it against this repo's conventions (error shape, ack shape, log format). |
| AI9 | No "temporary" security shortcuts — no `origin: "*"` with credentials, no auth bypass flag, no `NODE_TLS_REJECT_UNAUTHORIZED=0`, not even behind `if (dev)`. |
| AI10 | When a task is ambiguous, ask or choose the conservative option and state the assumption. Do not silently pick the more complex design. |

Operational loop and prompt templates: [10-AI-WORKFLOW](./10-AI-WORKFLOW.md).

---

## 14. Prohibited list

| Prohibited | Why |
|-----------|-----|
| `eval`, `new Function`, `vm` | Injection |
| `dangerouslySetInnerHTML` with untrusted text | XSS |
| String-built SQL | Injection — use Prisma or bound params |
| Tokens/message history in `localStorage` | XSS persistence |
| Provider calls from the browser | Key exposure |
| `cors({ origin: '*', credentials: true })` | Bypasses origin checks |
| `console.log` in app source | Leaks text, unstructured |
| `process.env.X!` | Crashes late instead of failing at boot — use validated config |
| Wildcard socket broadcast | Fan-out to strangers |
| Unbounded `Promise.all` over user input | Provider cost + memory |
| Force-push to `main` | Loses others' work |
| Disabling a failing test | Hides the defect |
| Committing `.env`, keys, or a DB dump | Leak |

---

## 15. Review checklist (for the human)

1. Does it meet the acceptance criterion, or does it merely look like it?
2. Is authorization checked server-side on **every** path, including the socket?
3. What happens when the provider is down, slow, or rate-limited?
4. What happens on reconnect, duplicate send, and out-of-order delivery?
5. Can this be abused for cost (spam, huge text, many languages)?
6. Is anything user-visible dependent on a string that can be `undefined`?
7. Would a new contributor understand this file in 60 seconds?
8. Are the docs still true?
