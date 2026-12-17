# 12 — UX Specification

**Status:** Frozen for P1–P5; §1–§5 record what ships, including the gaps · **Design driver:**
persona P1 (Mira) — "would she rather switch to Google Translate than use this?"

Where this document and the code disagree, the gap is listed rather than hidden. Three standing
differences: the UI chrome is English-only (L-04), so the Portuguese strings below are illustrations,
not shipped copy; the app is a single page with no routes (L-10); and the language picker is a
`<select>` on each bubble, not a modal (M2).

The product's entire claim is *invisibility*. Every pixel either reduces the number of decisions a
user makes, or it is decoration that should be removed.

---

## 1. Screens

| # | Screen | How it ships |
|---|--------|--------------|
| S1 | Join | The only route. Name, language, room code or "Create a room" |
| S2 | Chat | Replaces S1 in place after joining: header, message log, composer |
| S3 | Rooms menu | Overlay from the header; switches between joined rooms, Esc closes it |
| S4 | Profile editor | Overlay: display name and language, plus the devices list for an account; Esc closes it |
| M1 | Banners | Inline above the log: offline, queued, reconnecting, server restarting |
| M2 | Language picker | A `<select>` on each bubble's toggle row, not a modal |
| M3 | Translation unavailable | Inline in the bubble with Retry, not a modal |

There are no client-side routes: the open room is UI state, so a reload returns to S1 (L-10). No
settings page, no onboarding tour. Three inputs and you are talking.

---

## 2. S1 — Join screen

```
┌─────────────────────────────────────────────┐
│  BabelBridge                                │
│  Type in your language. Read in yours.      │
│                                             │
│  Your name                                  │
│  ┌───────────────────────────────────────┐  │
│  │ Mira                                  │  │
│  └───────────────────────────────────────┘  │
│                                             │
│  You read and write in                      │
│  ┌───────────────────────────────────────┐  │
│  │ Português (Brasil)              ▾     │  │
│  └───────────────────────────────────────┘  │
│                                             │
│  Room code          or create a new room    │
│  ┌──────────────────┐  ┌─────────────────┐  │
│  │ K7QM2XPD         │  │  Create room    │  │
│  └──────────────────┘  └─────────────────┘  │
│                                             │
│  [        Join room        ]                │
└─────────────────────────────────────────────┘
```

Rules:

- The shipped UI labels itself **SignBridge**; the repository and these documents keep the product
  name BabelBridge. The wireframe above still says BabelBridge.
- The language list is sorted by native name and every option shows its **native** name
  (`日本語`, not `Japanese`) plus the English name in a muted second line. People find their own
  language by recognizing it, not by reading English.
- The join button is disabled until name + language + (code or create) are present. No failures
  caused by a disabled-looking button that does nothing.
- `Enter` submits; the first field is autofocused; the language defaults from `navigator.language`
  when it matches a supported language, otherwise to English.
- Errors appear **under the relevant field**, in one line, and never clear the form.
- The subtitle states the privacy truth in one sentence: "Messages are translated on our server by
  DeepL." No hidden disclosure.

**Interface language (6.11).** The interface is in the reader's language, not English by default.
`useStrings()` resolves the language from the session user, else `navigator.language`, and falls back
to English; all 30 languages in `packages/shared/src/languages.ts` have a full catalog, from `en`,
`pt-BR` and `ja` to `zh-TW`, `vi` and `th`. The switch needs no reload, and
`<html lang>` and `<html dir>` follow, so an
Arabic interface reads right-to-left. The mirrored layout was checked on the join card and the room
header on 2026-12-14: avatar on the right, tools on the left, composer right-to-left. A few spacing
utilities stay physical, so a full layout audit of every panel is still owed. A compact **Interface language** select, on the join
card and in the room header, pins a catalog language by hand for this device (`bb.uiLang`);
**Match my language** is the default and follows the profile again. The choice does not change the
language you read messages in — that is still the profile language.

**Recovery (6.3 follow-up).** Sign-up and "Keep this room" end on a **Recovery code** card: the code
in monospace, a copy button, one paragraph saying it is shown once, and "I saved it" — the room does
not open until that is pressed, because a code nobody wrote down is no code. The sign-in tab has
"I forgot the passphrase", which asks for account name, recovery code and a new passphrase, then shows
the replacement code through the same card.

**Account panel (6.3).** Below the form, a collapsed disclosure: "Have an account? Sign in to keep
your rooms". It opens a two-tab panel (Sign in / Create account) with Account name, Passphrase, and
— for sign-up — the name and language fields. Rules:

- Guests never need it. The whole demo path works without an account.
- Signing in **replaces** the panel with the app: the newest room opens automatically, because the
  room list badge only means something if rooms come back.
- A signed-in user with no rooms stays on the join form; the next join is added to the account, not
  to a fresh guest.
- Failures keep the form values. Wrong passphrase and unknown handle show the same message by design.
- The token is still memory-only (ADR-005), so a reload lands on S1 and asks for the passphrase
  again. Rooms, history and read markers are on the server and come back on sign-in.
- The **⋯** menu in the chat header shows **Sign out** only for an account, next to **Leave**. Sign
  out revokes every session of that account.
- For an account, the profile editor (S4) ends with **Signed in on**: one row per live session, the
  oldest first, each showing its date, and the current one marked "this device" without a button.
  **Sign out** on another row ends that device only (FR-42). The list says "Loading…" while it
  loads and shows the server's message if it cannot.
- A guest in a room sees **Keep this room** in the **⋯** menu instead. It opens one inline card under the header with
  Account name and Passphrase, and keeps the room, its messages and the read state. On success the
  button is replaced by **Sign out**; on failure the card stays with the message under the fields.
  The two failures a user can hit are "that account name is taken" and "cannot reach the server".

---

## 3. S2 — Chat

```
┌──────────────────────────────────────────────────────────────┐
│ ← Design sync        K7QM2XPD ⧉      ● 3 online      [lang]  │
├──────────────────────────────────────────────────────────────┤
│                                                              │
│                        Bom dia! A reunião é às 10h.    14:02 │
│                        ┌───────────────────────────────┐     │
│                        │ Bom dia! A reunião é às 10h.  │     │
│                        │ traduzido do português  ⌄     │     │
│                        └───────────────────────────────┘     │
│                                                   Mira ●    │
│                                                              │
│  ┌───────────────────────────────┐                           │
│  │ おはようございます！会議は10時です。 │                     │
│  │ ⌄ original                    │                   14:03   │
│  └───────────────────────────────┘                 Kenji ●  │
│                                                              │
│                                          Kenji is typing…    │
├──────────────────────────────────────────────────────────────┤
│ ┌────────────────────────────────────────────────────────┐   │
│ │ Message in Português (Brasil)…                    ⇧↵   │   │
│ └────────────────────────────────────────────────────────┘   │
│ 0/2000                                   Translation on ⓘ   │
└──────────────────────────────────────────────────────────────┘
```

### 3.1 Message bubble anatomy

| Element | Rule |
|---------|------|
| Text | The reader's language by default; `white-space: pre-wrap`, `overflow-wrap: anywhere`, `dir="auto"` |
| Status line | Only when `status !== "same"`: `traduzido do português`, `tradução indisponível`, `tradução pausada` |
| Original toggle (`Original`) | Swaps the bubble's text in place to the sender's exact words and back to the translation. An `aria-pressed` button whose label becomes `Hide original`; keyboard reachable |
| Timestamp | `HH:mm`, muted, never the primary affordance |
| Author | Only on the first bubble of a group; avatar initial otherwise |
| Own messages | Right-aligned; others left-aligned. This does **not** mirror for RTL messages — bubble alignment is about *ownership*, not language |

### 3.2 Translation states (all six, all designed)

| `status` | Bubble shows | Toggle | Retry |
|----------|--------------|--------|-------|
| `translated` | Translated text | Yes | No |
| `cached` | Same as translated (never expose caching in the UI) | Yes | No |
| `same` | Original text, no status line | No (it is the original) | No |
| `fallback` | Translated text | Yes | No |
| `failed` | **Original text**, muted, with `⚠ Translation unavailable` | n/a | Yes — "Retry" |
| `budget_exhausted` | **Original text**, neutral chip `Translation paused` | n/a | No (explain why in a tooltip) |
| `translating` (client-side) | Original text with a subtle left-to-right shimmer on the status line | Yes | No |

Rules:

- If the translation has not arrived, show the original. **Never** show an empty bubble skeleton
  where the text will be — the reader can already start reading.
- Never replace translated text with the original silently. The status line is the difference between
  "this is what they said" and "this is a machine's guess".
- `budget_exhausted` is neutral, not an error: the product is working as designed, the operator's cap
  was hit.

### 3.3 Composer

- Grows from 1 to 6 lines, then scrolls.
- `Enter` sends; `Shift+Enter` newline. On touch, the send button is the only send affordance.
- Character counter appears only past 1 600 chars; turns red past 2 000 and blocks send with inline
  copy ("2 000 characters maximum"), never dropping the text.
- "Message in Português (Brasil)" placeholder names the sender's own language. This is the core
  reassurance: *you are writing in your language, they will read in theirs.*
- The send button has three visual states: idle (disabled when empty), sending, send.
- Typeahead/mention/emoji pickers are out of scope.

### 3.4 Header

- One row at normal widths. Left: the room mark with a connection dot (green online, amber not
  online, with a tooltip), the room name, and the join code with a copy button (`⧉`, "Copied" for
  2 s). Under the name: the online people (count and name chips).
- Right: the interface language select, the **Rooms** menu, the profile chip, and one **⋯** button
  (**More options**, translated in every catalog).
- The **⋯** menu holds the secondary items: **New code**, **Translation**, **Moderation** (owner
  only), **Glossary**, then **Keep this room** (guest) or **Sign out** (account), and **Leave**.
  Esc closes it and returns focus to the button. The same inline panels open under the header as
  before.
- The language select opens M3. Changing it takes effect for **new** messages and is announced with
  a one-line toast: "You'll now read messages in English."
- No separate **Connected** pill and no member count in the header: the dot plus the offline banner
  carry the connection state, and the presence chips name the members.
- No menu of features that do not exist.

---

## 4. States (every one must exist)

| State | Where | Copy | Visual |
|-------|-------|------|--------|
| Connecting | App boot | "Connecting…" | Banner strip above the log, no spinner over content |
| Reconnecting | Banner | "Reconnecting… messages will be sent when you are back." | Amber banner, composer still editable, queued count |
| Offline | Banner | "You're offline. Your messages are saved here." | Grey banner, queued count |
| Send failed (permanent) | Bubble | "Not sent. Retry" | Red-tinted bubble edge, retry button |
| Empty room | Message list | "No messages yet. Say hello in Português." | Centered, muted, no illustration needed |
| Empty search/member list | — | Not applicable this cycle | — |
| Translation failed | Bubble | "Translation unavailable" + Retry | Muted original |
| Budget paused | Chip + tooltip | Chip "Translation paused", tooltip explains the usage cap and that the original is shown | Neutral grey chip |
| Auth expired | Join screen | No modal: the token is memory-only, so expiry or a reload lands on S1 with the form ready; an account user signs in again and their rooms return | — |
| Server restarting | Banner | Reuses the reconnecting banner (`system:notice` with `SERVER_RESTARTING`) | Amber banner |
| Room not found | Join form | The server's refusal appears as an inline error under the code field; the form keeps its values | Muted error line |
| Rate limited | Error line | Not designed in the UI yet: the send is refused and the refusal surfaces as an error, with no countdown | Muted error text |

No state may be represented by a disabled control with no explanation.

---

## 5. Interaction details that matter

| Behaviour | Spec |
|-----------|------|
| New message while scrolled up | Does not jump. There is no "new message" pill yet, so the only way back is scrolling |
| New message while at the bottom | Auto-scroll, but only if the user is within 80 px of the bottom |
| Focus | Incoming messages never steal focus. The composer keeps focus after sending |
| Original toggle | Per message, held in that bubble's own state (there is no virtualization); it resets on reload, because the session does |
| Typing indicator | One name, two names, or "3 people are typing…"; never shows yourself |
| Copy | Not implemented: no bubble context menu and no "copy original"; the room code is the only copy affordance |
| Edit (6.4) | Only on your own bubble: **Edit** opens a two-row textarea with **Save** and **Dismiss**. Save replaces the text for everyone and the meta line then shows **Edited** as a button. The reader's view updates in place; their translation may lag for a moment while the server translates the new text. A failure keeps the box open with the reason. Pressing **Edited** opens **Earlier versions** under the bubble, oldest first, each with its time — for every member, not only the author (FR-43) |
| Delete (6.4) | Only on your own bubble, in the meta line: **Delete** then **Delete for everyone?** plus **Dismiss**. No browser dialog. On success the bubble goes for everyone; on failure the bubble stays and the red bar above the list explains why. No undo, no tombstone |
| Glossary (6.2) | **Glossary** in the **⋯** header menu opens **Room glossary** under the header for every member: the owner gets a textarea (one term per line, **Save**), the others get read-only chips. The list is never secret, only unchangeable. A save replaces the whole list, so removing a line removes the term |
| Long message (6.1) | Over 240 characters, the translation appears sentence by sentence: the bubble grows while the rest translates, then settles on the whole text. The next sentence replaces the previous text, never appends a duplicate, and an older partial never shortens what is already shown. If a later sentence fails, the draft is dropped: the bubble shows the original with **translation unavailable**, so nobody reads half a message as the whole one |
| Report (6.5) | On every message that is not yours, in the meta line: **Report** opens the four reasons (**Spam**, **Abuse**, **Offensive**, **Other**) plus **Dismiss**; one press files it and the label becomes **Reported**. No browser dialog, and the author is never told |
| Moderation (6.5) | Owner only, in the **⋯** header menu: **Moderation** opens **Who can speak** (every other member with **Mute** or **Allow to speak**) and **Reported messages** (text, reporter, reason, date). A mute takes effect for that member on their next send; the refused send shows the red bar |
| This is wrong (6.6) | On a translated bubble (not while the original is shown), in the meta line: **This is wrong**. One press files it and the label becomes **Thanks, reported**; a failed call shows one line of red copy and the button stays. The original and the translation both stay on screen; nothing is rewritten |
| Translation panel (6.6) | Owner only, in the **⋯** header menu: **Translation** opens **Reports of wrong translations** (original text, translated text, reporter, language, date). There is no translator picker: DeepL is the only translator (ADR-020, 2026-12-16). The panel sits beside **Glossary**, so the owner can pin the bad word next |
| Muted composer (6.5) | A muted member sees one sentence in the composer's place: the owner muted them. It appears when the loaded member list already says so, and immediately after the first refused send (`MUTED`). There is then no textarea, so the app stops promising something the server will refuse; the refused bubble stays as **Not sent** with **Retry** until the mute is lifted |
| Language change | Announced via toast, never retroactive (FR-03) |
| Tab hidden | Presence heartbeat pauses and typing stops; messages still arrive and render in order on return. There are no read receipts |
| Long text | 2 000 chars wraps, never horizontal-scrolls the page |
| Emoji-only message | No special sizing: it renders like any other text (the `src===tgt` short-circuit still means no provider call) |

---

## 6. Accessibility (NFR-07, NFR-09)

| Requirement | Implementation |
|-------------|----------------|
| Contrast | ≥ 4.5:1 for body text, ≥ 3:1 for large text and UI borders. Check both light and dark surfaces actually shipped |
| Keyboard path | Tab order: header → member list → message list (scrollable region, focusable) → original toggles → composer → send |
| Landmarks | `<main>`, `<header>`, message list as `role="log"` with `aria-live="off"` — log semantics for navigation, not a live region |
| Announcements | One visually-hidden `role="status"` `aria-live="polite"` `aria-atomic="true"` region announces an incoming message as "Kenji: おはようございます": the reader's translation when one exists, the original otherwise. Own messages and the initial history are silent. **Not** on the typing indicator (noise) |
| Labels | Every icon button has an accessible name (`aria-label="Copy room code"`) |
| Focus visible | 2 px ring, offset, never `outline: none` without a replacement |
| Motion | Respect `prefers-reduced-motion`: shimmer becomes a static label, banners do not animate |
| Direction | `dir="auto"` per message — the HTML-level equivalent of `unicode-bidi: plaintext`, which is what browsers apply to auto directionality, so no CSS property is set; app chrome LTR regardless of content |
| Zoom | Usable at 200 % with no horizontal scroll for the chat column |
| Screen reader | A new message reads as "Kenji: おはようございます" not the raw markup; the original toggle is a real `<button>` with `aria-pressed`, whose label flips between "Original" and "Hide original" (not `aria-expanded`: nothing is disclosed, the bubble's text swaps in place) |

**Why the message list itself is not a live region.** `role="log"` implies `aria-live="polite"`, so appending a bubble would make a screen reader diff the whole subtree: the timestamp, the `Original` toggle and a 30-option language picker along with the text. The list therefore keeps the log role for navigation with an explicit `aria-live="off"` (which overrides the role's implicit value), and the announcement comes from the separate `role="status"` region above. Removing either half without the other breaks this: drop the `off` and every message is read twice, drop the status region and nothing is announced.

**Unread badge (FR-36).** A room that is not open and has messages past your read marker shows
"3 new" in the room list, in place of the role word. The badge is text plus a pill, not a dot, and
its accessible name is "3 unread messages". The open room never shows a badge: you are looking at
it. The badge clears as soon as the read ack comes back, without waiting for a list refresh.

**Seen state (FR-36).** Under a message the reader sent, the meta line may add "Seen by 1". It
appears only when at least one other member has read past that message's `seq`, and it is text,
not a tick icon, so a screen reader and a colour-blind reader both get it. A single member on
their own never sees it — you cannot be seen by yourself. The marker is stored per member, so it
survives a reload and arrives in the `room:join` member list.

Do not use color alone to convey state (failed vs paused vs offline) — every state has a word.

---

## 7. Responsive layout

| Breakpoint | Layout |
|------------|--------|
| < 640 px | Single column; header collapses to name + online dot; member list becomes a sheet |
| 640–1024 px | Single column, wider bubbles (max 70 % width) |
| > 1024 px | Optional member rail on the right (240 px); chat column max-width 720 px, centered |

Bubbles cap at `min(72ch, 70%)` so long lines stay readable in any language. The page never scrolls
horizontally; the message list is the only scroll container.

---

## 8. Language picker (M3)

- Searchable by native name, English name, and ISO code.
- Grouped: "Recent", "All languages" (alphabetical by English name).
- Every language in the table has a DeepL code (2026-12-16), so no language shows an unsupported
  note. If a future row has `deepl: null`, show that the translation is unavailable and the original
  is shown (no fallback provider).
- Shows the direction for RTL languages with a small indicator.
- Keyboard: type to filter, `↑/↓` to move, `Enter` to select, `Esc` to close, focus returns to the
  trigger.

---

## 9. Microcopy rules

1. Sentence case, no exclamation marks except the empty state's greeting.
2. Name the **thing**, not the system: "Translation unavailable", not "Error 503".
3. Never blame the user: "That room code doesn't exist" not "Invalid input".
4. Explain the wait when it is ours: "Translating…" only if we truly cannot show anything else.
5. One sentence, max ~90 chars per line of UI copy.
6. No jargon: no "socket", "provider", "fan-out" in the UI. `/healthz` is for operators, not users.
7. All strings live in `i18n/en.json` (NFR-08). A literal in JSX is a bug.

---

## 10. Visual direction (deliberately minimal)

| Token | Value | Note |
|-------|-------|------|
| Background | near-white `#FAFAF9` / near-black `#0C0A09` | Warm neutral, not pure grey |
| Surface | white / `#171412` | Bubbles sit on surface |
| Own bubble | accent tint (`#EEF2FF` / `#1E1B4B`) | Distinguishable without being loud |
| Other bubble | neutral (`#F5F5F4` / `#262220`) | |
| Accent | indigo `#4F46E5` | Send button, focus ring, links |
| Warning | amber `#B45309` | Reconnect, paused |
| Danger | red `#B91C1C` | Failed send only |
| Radius | 14 px bubbles, 10 px inputs | Soft, not pill-shaped |
| Type | system UI stack; `1rem` base, `0.8125rem` metadata | No webfont — script coverage matters more than a brand face |
| Density | 12 px vertical gap between groups, 4 px within | |

No gradients, no glassmorphism, no illustrations. The translated text is the interface.

---

## 11. UX acceptance criteria

- [ ] A new user reaches a sent message in ≤ 3 interactions after landing
- [ ] Every translation state in §3.2 is renderable and has copy
- [ ] Every state in §4 exists and is reachable in dev via a toggle or a forced failure
- [ ] Keyboard-only: join → send → read → reveal original → change language
- [ ] 200 % zoom: no horizontal scroll, no clipped composer
- [ ] Arabic message: bubble RTL, page LTR, alignment still by ownership
- [ ] 2 000-char message: wraps, send allowed, counter correct
- [ ] Reduced motion: no shimmer animation, states still legible
- [ ] Nothing on screen claims privacy the architecture does not provide
