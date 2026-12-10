# 10 — AI Workflow (Vibe Coding Playbook)

**Status:** Operational guide · **Audience:** whoever is prompting the agent

This project is built mostly by an AI agent under human direction. The failure mode of that setup is
not bad code — it is **plausible code that does not match the design**, written confidently and
committed unread. This document is how we avoid that.

---

## 1. The loop (one task = one loop)

```
1. PICK      one task from 04-PHASES, with its requirement IDs
2. BOUND     state the files it may touch and the ones it must not
3. CONTRACT  paste the relevant schema / event names / acceptance criterion
4. PLAN      agent lists files + approach + risks, no code yet
5. BUILD     agent implements in one pass
6. VERIFY    agent runs typecheck + the narrowest test; reports exactly what it ran
7. REVIEW    human reads the diff, not the summary
8. RECORD    commit, update the phase checkbox, note anything cut
```

Rules that make the loop work:

- **Never** give a second task before the first is verified. Overlapping tasks produce diffs nobody
  can attribute.
- **Never** let the agent "also fix" something outside the task. If it notices a bug, it reports it;
  a second commit handles it.
- The agent's summary is not evidence. The diff and the command output are.

---

## 2. Prompt templates

### 2.1 Feature task

```
Task: P2.5 — Redis translation cache (FR-25)
Scope: apps/server/src/services/translation-cache.ts (new),
       apps/server/src/services/translation.service.ts (edit only the cache lookup),
       packages/shared/src/types/translation.ts (add CacheEntry type)
Do not touch: socket handlers, prisma schema, web app.

Contract:
- key   bb:tr:v1:{provider}:{src}:{tgt}:{sha256(normalizedText)}
- value {"v":1,"text":...,"detectedSourceLang":...,"provider":...,"billedChars":...}
- TTL   30 days, set atomically with the write
- miss or parse failure => null, log warn at most once/minute, never throw
- do not cache failures

Acceptance: identical text twice => one provider call; test with the fake provider.

Before coding: list the files you will change and the edge cases you see.
After coding: run `npm run typecheck` and `npm run test:unit -- translation`, then tell me
exactly what passed and what you did not verify.
```

### 2.2 Bug fix

```
Bug: duplicate bubbles after reconnect (FR-15 / T-MSG-02)
Repro: two contexts, message A sends, connection dropped after server ack but before client
       receives it, reconnect => two bubbles with the same text.
Find the cause first. Do not change the server unless the server is at fault.
Constraints: no weakening of the clientId idempotency path; no `any`; keep the store's dedupe O(1).
Acceptance: repro no longer shows two bubbles; a new test covers it; existing tests unchanged.
```

### 2.3 Review request

```
Review the diff against docs/02-RULES.md and docs/05-SECURITY.md.
For each violation: file:line, which rule, and the minimal fix.
Do not change code in this pass. Do not invent rules that are not in the docs.
```

### 2.4 Design question

```
We need to support 8 languages in one room without exceeding 5 provider calls per message.
Options I see: (a) eager top-5 by member count, (b) lazy on render, (c) hybrid.
Argue for one, with the failure mode of each. Do not write code.
```

---

## 3. Context budget

An agent that has read the whole repo will still miss the one sentence that matters. Feed it
deliberately:

| Always include | Include when relevant | Never paste |
|----------------|----------------------|-------------|
| The task + requirement IDs | The provider's doc excerpt | The whole 300-line architecture doc |
| Relevant schema/type definitions | The failing test output | Secrets, real keys, `.env` |
| The acceptance criterion | The DB table definition | Screenshots of a real conversation |
| The blast radius (files) | The exact error message | Another project's code |

Rule of thumb: if a competent contractor would need it to do the job, include it; otherwise let the
agent ask.

---

## 4. Hard guardrails (repeat them in every session)

1. Do not add dependencies without approval.
2. Do not disable types, lint rules, or tests to make something pass.
3. Do not invent API signatures — read the installed `.d.ts` or the docs.
4. Do not touch files outside the stated scope.
5. Do not claim something works without running it.
6. Do not log message text, tokens, or keys.
7. Do not put secrets in client code, ever, for any reason, including "temporarily".
8. Do not use `origin: '*'`, `eval`, or `dangerouslySetInnerHTML`.
9. Ask when the requirement is ambiguous; guessing is allowed only for reversible, local choices.
10. Report what you did **not** verify.

These mirror [02-RULES §13](./02-RULES.md) and `AGENTS.md`. If the agent breaks one, that is a
process failure — fix the prompt, not just the code.

---

## 5. Common AI failure modes in this project

| # | Failure | How it shows up | Fix |
|---|---------|-----------------|-----|
| F1 | **Happy-path translation** | Works in a demo, ignores timeout/429/empty-result | Ask explicitly: "what happens on 429, timeout, and empty translation?" |
| F2 | **Duplicate ownership of state** | Messages stored in a React state array *and* a store, reconciled differently | One store, derived values, reconcile by `clientId` |
| F3 | **Hallucinated socket API** | `io.to(room).except(socket).emit(...)` variants that do not exist in the installed version | Check the Socket.IO docs/typings; verify with a two-client test |
| F4 | **Auth in the handler** | `if (payload.userId === socket.data.user.id)` used as authorization | Authorization is membership in the DB, checked in the service |
| F5 | **Blocking the ack** | `await translate()` before acking the send | Ack after persist; translations are a follow-up event |
| F6 | **Copy-paste config drift** | Language list duplicated in the client | Import from `packages/shared` |
| F7 | **Silent catch** | `catch { return null }` around the provider call | Map to an error code and a visible state |
| F8 | **Test theater** | Test asserts `expect(result).toBeDefined()` | Assert the behavior: call count, status, ordering |
| F9 | **Scope creep** | "While I was there I refactored the store" | Revert; separate PR |
| F10 | **Over-engineering** | Event sourcing, CQRS, or a queue for a 20-person chat | Point at the architecture doc's rejected alternatives |
| F11 | **Logging text** | `logger.info({ text })` | Log `textLength`/`textHash` |
| F12 | **Confident false success** | "All tests pass" with no command output | Require the command and its output in the message |

---

## 6. Reviewing AI output (5-minute pass)

Read the diff in this order — highest risk first:

1. **Auth/authz**: any new route or event — where is membership checked?
2. **Trust boundary**: is the payload parsed before use? Is `.strict()` there?
3. **Error paths**: what happens on throw, timeout, empty? Is there a visible state?
4. **Cost**: does this add a provider call or a fan-out? Is it cached? Is it deduped?
5. **Types**: any `any`, `!`, `as` that silences a real mismatch?
6. **Logs**: any text, token, or key?
7. **Scope**: files changed that were not in the brief?
8. **Tests**: do they assert behavior, and would they fail if the feature broke?

If any of 1–4 is unclear, stop and ask. Those are the ones that lose demos.

---

## 7. Session hygiene

- **One phase per session.** Long sessions drift: the agent forgets the contract and starts
  improvising names.
- Start each session with: the phase, the contract excerpt, and the rule list (or `AGENTS.md`).
- When the agent starts disagreeing with the docs, re-paste the doc section rather than arguing.
- If two attempts fail on the same bug, stop and read the code yourself. A third prompt usually
  produces a workaround nobody understands.
- Before a long break: commit, update the status board, write a 3-line "next action" note.
- Never let an unattended agent run a deploy, a migration against shared data, or a git push.

---

## 8. What the human must do (non-delegable)

| Task | Why it cannot be delegated |
|------|---------------------------|
| Obtain provider keys, accept their terms | Legal/account ownership |
| Decide the product trade-offs (guest auth? retention?) | Product judgment |
| Rehearse the demo | Only a human can judge how it reads |
| Read the security checklist and sign it | Accountability |
| Approve destructive migrations | Irreversible |
| Say "no" to scope | The agent will happily build more |

---

## 9. Prompt snippets worth keeping

**Force verification**
> Run the narrowest command that proves this works and paste its output. If you cannot run it, say so
> and explain what a human should run.

**Force honesty about failure**
> List every path this code can take that ends in a non-success state, and show where each one is
> handled and what the user sees.

**Force contract compliance**
> Compare your implementation to docs/06-API-CONTRACT.md §3.3 line by line. Report any divergence
> before fixing it.

**Force scope discipline**
> You changed files outside the brief. Revert those changes and explain what you were trying to do.

**Force cost awareness**
> How many provider calls does this code make for one message in a room with 5 members speaking 4
> languages? Show the arithmetic.

---

## 10. Definition of a good AI-assisted commit

- The human can explain every line without re-reading the prompt.
- It does one thing, and the commit message says which requirement it serves.
- It was verified by a command whose output the human saw.
- It did not require weakening a rule to pass.
- If it is reverted tomorrow, nothing else breaks.
