# AGENTS.md

You are working on **BabelBridge**, a real-time chat app where every message is translated
server-side into each reader's language. This file is binding. `docs/02-RULES.md` is binding too;
where they differ, stop and ask.

## Read order (before writing anything)

1. `README.md` — stack, layout, status board
2. `docs/01-REQUIREMENTS.md` — the requirement IDs you are implementing
3. `docs/02-RULES.md` — how code is written here
4. `docs/03-ARCHITECTURE.md` — the shape you must not violate
5. `docs/06-API-CONTRACT.md` — the wire, frozen
6. `docs/05-SECURITY.md` — controls that are not optional

For a task about translation, also read `docs/07-DATA-MODEL.md` (cache keys) and
`docs/08-TESTING.md` (fakes). Do not read all twelve docs to answer a small question.

## Hard rules

1. **No new dependencies** without an ADR in `docs/11-RISK-AND-DECISIONS.md` and human approval.
2. **No `any`, `@ts-ignore`, `@ts-expect-error`, `eslint-disable`, skipped tests.** Fix the cause.
   If a rule is genuinely wrong, change the rule in its own PR.
3. **No `console.log`** in `apps/server/src` or `apps/web/src`. Use the structured logger.
4. **No secrets** in code, logs, client bundles, or error messages. Provider keys are server-only env.
5. **No `dangerouslySetInnerHTML`**, no `eval`, no `new Function`, no string-built SQL, no
   `child_process`.
6. **No `origin: '*'`** for CORS, ever, including "temporarily".
7. **Authorization is a server-side membership check** on every route and every socket event. Never
   trust `userId`, `roomId`, `seq`, or `role` from a payload.
8. **Every inbound payload parses a `.strict()` Zod schema** from `packages/shared` before any I/O.
9. **A translation never touches `messages.text`.** Only the author may replace it, and only through `message:edit`, which sets `edited_at`. No server job and no provider writes that column.
10. **Every client→server socket event has an ack** shaped `{ok:true,data}|{ok:false,error}`.
11. **Do not block the send ack** on translation, or on anything slower than persistence.
12. **Out of scope unless the task says so:** editing/deleting messages, attachments, E2E, SSO,
    microservices, a queue, or a second datastore.

## Key invariants (break one and the product breaks)

| Invariant | Where enforced |
|-----------|----------------|
| Ordering is by `seq`, per room, ascending | `seq:room:{id}` via Redis `INCR`; `unique(roomId, seq)` |
| A retried send never duplicates | `idem:{userId}:{clientId}` + `unique(authorId, clientId)` |
| One translation per distinct target language | Fan-out set, `MAX_FANOUT_LANGS = 5` |
| Identical text costs one provider call | `bb:tr:v1:{provider}:{src}:{tgt}:{sha256}` |
| `src === tgt` ⇒ zero provider calls | Translation service short-circuit |
| Budget exhaustion degrades, never fails | `status: "budget_exhausted"` + original delivered |
| Redis loss is recoverable | `ensureSeq()` reseeds from `MAX(seq)` |
| The client sees its own language by default | `message:new` + `message:translated` merge |

## Layout and layering

```
packages/shared   → schemas, types, language table, error codes. Pure. No env, no I/O.
apps/server       → http/ + realtime/ (transport) → services/ (rules) → providers/ + store/ (I/O)
apps/web          → React SPA. Never imports from apps/server.
```

- A handler validates, calls a service, acks. No business logic in handlers.
- A service never imports `socket.io` or Express types.
- A provider never leaks its vendor's error shape upward; map to our codes.

## Commands you are expected to run

```bash
npm run typecheck        # must be clean
npm run lint             # must be clean (dependency-free rule check, 09 §3.2)
npm run test:unit        # narrow with `-- <pattern>` when possible
npm run test:e2e         # golden path; Chromium once: bun x playwright install chromium
```

`npm run test:service` does not exist: no automated test drives the Postgres or Redis adapters, so
every suite builds the memory store and needs no Docker (`09 §3.2`). The manual script
`verify:durable` does drive them against a live server (`09 §3.2b`). Do not report `test:service`
as run.

Report the exact command and its result. Never claim a check passed without running it.

## How to work on a task

1. Restate the requirement IDs and the acceptance criteria you are implementing.
2. List the files you will change. Wait for approval if any file is outside the stated scope.
3. Implement in one pass, following existing patterns before inventing new ones.
4. Run the narrowest verification. Fix failures; do not suppress them.
5. Report: what changed, what you ran and saw, and **what you did not verify**.

## Definition of done

```
[ ] Acceptance criteria met, requirement IDs named
[ ] typecheck + lint + relevant tests pass
[ ] Error, loading, empty, offline, and degraded states handled
[ ] No auth bypass, no unvalidated input, no missing ack
[ ] No message text, token, or key in logs
[ ] Contract/docs updated if a payload or env var changed (same PR)
[ ] No unrelated files touched
```

## When unsure

- Ambiguous requirement → choose the conservative option, state the assumption, keep it reversible.
- An API you think exists → verify it in `node_modules/*/dist/*.d.ts` or the docs. Do not invent it.
- A design question with two defensible answers → ask. Do not silently pick the more complex one.
- A test that fails for an unclear reason → stop and report, do not weaken the test.
