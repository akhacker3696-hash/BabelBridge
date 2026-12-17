/**
 * The single store for server state (02-RULES §9). Messages are reconciled by
 * `clientId` and deduped by `message.id`, never by array index.
 *
 * Presence and typing live here too: both are server-authoritative and arrive as socket
 * events, so a component must never keep its own copy (FR-31, FR-32).
 */

import type {
  MemberDto,
  MessageDto,
  PresenceMemberDto,
  RoomSummaryDto,
  SendMessageResultDto,
  TranslationDto,
  UserDto,
} from '@babelbridge/shared';
import { useSyncExternalStore } from 'react';

/** `queued` is offline-only: the message is kept and flushed on reconnect (FR-34). */
export type MessageStatus = 'queued' | 'sending' | 'sent' | 'failed';
export type ConnectionState = 'connecting' | 'online' | 'reconnecting' | 'offline';

export type BudgetWarning = {
  readonly scope: 'user' | 'global';
  readonly usedChars: number;
  readonly capChars: number;
  readonly resetsAt: string;
};

export type ChatMessage = {
  readonly clientId: string;
  readonly id: string | null;
  readonly seq: number | null;
  readonly authorId: string;
  readonly authorName: string;
  /** Needed for "translated from Portuguese"; the sender types in their own language. */
  readonly authorLanguage: string;
  readonly text: string;
  readonly createdAt: string;
  /** ISO time of the last edit; null means the text is the one first sent (6.4). */
  readonly editedAt: string | null;
  readonly status: MessageStatus;
  /** The original is always here; the map holds derived text per language (G4). */
  readonly translations: Record<string, TranslationDto>;
};

/** A send that has not been acknowledged yet; flushed on reconnect in order (FR-34). */
export type PendingSend = {
  readonly clientId: string;
  readonly roomId: string;
  readonly text: string;
};

export type ChatState = {
  readonly room: RoomSummaryDto | null;
  readonly members: MemberDto[];
  readonly presence: PresenceMemberDto[];
  /** Users currently typing in this room, the reader excluded (FR-32). */
  readonly typers: { readonly userId: string; readonly displayName: string }[];
  /** Highest `seq` each member has seen, the reader included (Phase 6.7). */
  readonly reads: Readonly<Record<string, number>>;
  readonly messages: ChatMessage[];
  readonly lastSeq: number;
  /** Pagination cursor for `seq < nextBeforeSeq` (FR-33). */
  readonly hasMore: boolean;
  readonly nextBeforeSeq: number | null;
  readonly isPaging: boolean;
  readonly pending: PendingSend[];
  readonly connection: ConnectionState;
  readonly error: string | null;
  /** Set when the server reports ≥ 80 % of a translation cap (FR-28). */
  readonly budgetWarning: BudgetWarning | null;
};

const EMPTY: ChatState = {
  room: null,
  members: [],
  presence: [],
  typers: [],
  reads: {},
  messages: [],
  lastSeq: 0,
  hasMore: false,
  nextBeforeSeq: null,
  isPaging: false,
  pending: [],
  connection: 'connecting',
  error: null,
  budgetWarning: null,
};

let state: ChatState = EMPTY;
const listeners = new Set<() => void>();

function publish(next: ChatState): void {
  state = next;
  for (const listener of listeners) listener();
}

export function subscribeChat(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getChatState(): ChatState {
  return state;
}

export function useChatState(): ChatState {
  return useSyncExternalStore(subscribeChat, getChatState, getChatState);
}

/** Sent messages sort by `seq`; optimistic ones (no seq yet) stay at the end, in order. */
function sortMessages(messages: ChatMessage[]): ChatMessage[] {
  return [...messages].sort((a, b) => {
    if (a.seq === null && b.seq === null) return 0;
    if (a.seq === null) return 1;
    if (b.seq === null) return -1;
    return a.seq - b.seq;
  });
}

function toChatMessage(message: MessageDto, authorName: string, authorLanguage: string): ChatMessage {
  return {
    clientId: message.id,
    id: message.id,
    seq: message.seq,
    authorId: message.authorId,
    authorName,
    authorLanguage,
    text: message.text,
    createdAt: message.createdAt,
    editedAt: message.editedAt,
    status: 'sent',
    translations: message.translations,
  };
}

/** Presence snapshot → the same order as the member list, which is stable. */
function presenceFromMembers(members: MemberDto[]): PresenceMemberDto[] {
  return members.map((member) => ({
    userId: member.userId,
    displayName: member.displayName,
    language: member.language,
    online: false,
  }));
}

export function initRoom(room: RoomSummaryDto, members: MemberDto[]): void {
  publish({
    ...EMPTY,
    room,
    members,
    presence: presenceFromMembers(members),
    reads: readsFromMembers(members),
    connection: 'connecting',
  });
}

/** Members arrive with their stored marker, so a rejoin shows "Seen" immediately. */
function readsFromMembers(members: MemberDto[]): Record<string, number> {
  const reads: Record<string, number> = {};
  for (const member of members) {
    if (member.lastReadSeq > 0) reads[member.userId] = member.lastReadSeq;
  }
  return reads;
}

/** `room:join` ack: the authoritative room snapshot, merged by message id. */
export function attachRoom(room: RoomSummaryDto, members: MemberDto[], messages: MessageDto[]): void {
  const known = new Set(state.messages.map((message) => message.id));
  const incoming = messages
    .filter((message) => !known.has(message.id))
    .map((message) =>
      toChatMessage(
        message,
        nameFor(members, message.authorId),
        languageFor(members, message.authorId),
      ),
    );

  const merged = sortMessages([...state.messages, ...incoming]);
  const lastSeq = merged.reduce(
    (max, message) => (message.seq === null ? max : Math.max(max, message.seq)),
    state.lastSeq,
  );
  const oldest = merged.find((message) => message.seq !== null)?.seq ?? null;

  publish({
    ...state,
    room,
    members,
    presence: mergePresence(state.presence, members),
    reads: { ...state.reads, ...readsFromMembers(members) },
    messages: merged,
    lastSeq,
    // A cold join has no cursor of its own; the REST page decides `hasMore`.
    nextBeforeSeq: state.nextBeforeSeq ?? oldest,
    connection: 'online',
  });
}

/** Keeps known online flags for members we already saw, so a join is not a flicker. */
function mergePresence(current: PresenceMemberDto[], members: MemberDto[]): PresenceMemberDto[] {
  const online = new Map(current.map((entry) => [entry.userId, entry.online]));
  return members.map((member) => ({
    userId: member.userId,
    displayName: member.displayName,
    language: member.language,
    online: online.get(member.userId) ?? false,
  }));
}

export function setPresence(members: PresenceMemberDto[]): void {
  publish({ ...state, presence: members });
}

/**
 * A read marker only moves forward. The server enforces the same rule, but the client
 * must not flicker when two tabs report different positions (Phase 6.7).
 */
export function setRead(userId: string, upToSeq: number): void {
  const current = state.reads[userId] ?? 0;
  if (upToSeq <= current) return;
  publish({ ...state, reads: { ...state.reads, [userId]: upToSeq } });
}

/** Typing is per room and ephemeral: a `false` event removes, a `true` adds or updates. */
export function setTyper(update: {
  userId: string;
  displayName: string;
  isTyping: boolean;
}): void {
  const without = state.typers.filter((typer) => typer.userId !== update.userId);
  const typers = update.isTyping
    ? [...without, { userId: update.userId, displayName: update.displayName }]
    : without;
  publish({ ...state, typers });
}

export function clearTypers(): void {
  if (state.typers.length === 0) return;
  publish({ ...state, typers: [] });
}

export function setPagination(input: { hasMore: boolean; nextBeforeSeq: number | null }): void {
  publish({ ...state, hasMore: input.hasMore, nextBeforeSeq: input.nextBeforeSeq });
}

export function setPaging(isPaging: boolean): void {
  publish({ ...state, isPaging });
}

/** Older page: prepended, deduped by id, and never re-sorted past the current head. */
export function prependHistory(
  messages: MessageDto[],
  readerName: (authorId: string) => string,
  readerLanguage: (authorId: string) => string,
): void {
  const known = new Set(state.messages.map((message) => message.id));
  const older = messages
    .filter((message) => !known.has(message.id))
    .map((message) => toChatMessage(message, readerName(message.authorId), readerLanguage(message.authorId)));

  publish({ ...state, messages: sortMessages([...older, ...state.messages]), isPaging: false });
}

export function addIncoming(message: MessageDto): void {
  if (state.messages.some((existing) => existing.id === message.id)) return;
  const next = sortMessages([
    ...state.messages,
    toChatMessage(
      message,
      nameFor(state.members, message.authorId),
      languageFor(state.members, message.authorId),
    ),
  ]);
  publish({
    ...state,
    messages: next,
    lastSeq: Math.max(state.lastSeq, message.seq),
  });
}

/**
 * The author replaced the text (6.4). The stored translations describe the old text, so
 * they are dropped and new ones arrive in a `message:translated` event.
 */
export function applyEdit(message: MessageDto): void {
  publish({
    ...state,
    messages: state.messages.map((existing) =>
      existing.id === message.id
        ? {
            ...existing,
            text: message.text,
            editedAt: message.editedAt,
            translations: {},
          }
        : existing,
    ),
  });
}

/**
 * A message the author removed (6.4). Idempotent: the author's own tab applies the same
 * removal twice, once from its ack and once from the room broadcast.
 */
export function removeMessage(messageId: string): void {
  if (!state.messages.some((message) => message.id === messageId)) return;
  publish({
    ...state,
    messages: state.messages.filter((message) => message.id !== messageId),
  });
}

export function addOptimistic(text: string, user: UserDto, clientId: string): void {
  const optimistic: ChatMessage = {
    clientId,
    id: null,
    seq: null,
    authorId: user.id,
    authorName: user.displayName,
    authorLanguage: user.language,
    text,
    createdAt: new Date().toISOString(),
    editedAt: null,
    status: 'sending',
    translations: {},
  };
  publish({ ...state, messages: [...state.messages, optimistic] });
}

export function markSent(clientId: string, result: SendMessageResultDto): void {
  publish({
    ...state,
    messages: sortMessages(
      state.messages.map((message) =>
        message.clientId === clientId
          ? { ...message, id: result.messageId, seq: result.seq, status: 'sent' }
          : message,
      ),
    ),
    lastSeq: Math.max(state.lastSeq, result.seq),
  });
}

export function markQueued(clientId: string): void {
  publish({
    ...state,
    messages: state.messages.map((message) =>
      message.clientId === clientId ? { ...message, status: 'queued' } : message,
    ),
  });
}

export function markFailed(clientId: string): void {
  publish({
    ...state,
    messages: state.messages.map((message) =>
      message.clientId === clientId ? { ...message, status: 'failed' } : message,
    ),
  });
}

/** Back to `sending` when a queued message is flushed on reconnect (FR-34). */
export function markSending(clientId: string): void {
  publish({
    ...state,
    messages: state.messages.map((message) =>
      message.clientId === clientId ? { ...message, status: 'sending' } : message,
    ),
  });
}

export function enqueueSend(pending: PendingSend): void {
  if (state.pending.some((entry) => entry.clientId === pending.clientId)) return;
  publish({ ...state, pending: [...state.pending, pending] });
}

export function dequeueSend(clientId: string): void {
  publish({ ...state, pending: state.pending.filter((entry) => entry.clientId !== clientId) });
}

export function getPending(): PendingSend[] {
  return state.pending;
}

/** Merge one pass of translations by message id; a later event overwrites (identical text). */
export function applyTranslations(
  messageId: string,
  translations: Record<string, TranslationDto>,
): void {
  if (!state.messages.some((message) => message.id === messageId)) return;
  publish({
    ...state,
    messages: state.messages.map((message) =>
      message.id === messageId
        ? { ...message, translations: { ...message.translations, ...translations } }
        : message,
    ),
  });
}

/**
 * A language that failed this pass (FR-48): any partial shown for it is dropped and the
 * entry becomes `failed`, so the bubble shows the original with "translation unavailable"
 * instead of a cut-off text the reader would take for the whole message.
 */
export function applyFailedTranslations(
  messageId: string,
  langs: readonly string[],
): void {
  const message = state.messages.find((row) => row.id === messageId);
  if (message === undefined || langs.length === 0) return;

  const translations = { ...message.translations };
  let changed = false;
  for (const lang of langs) {
    if (translations[lang]?.status === 'failed') continue;
    translations[lang] = { text: message.text, status: 'failed' };
    changed = true;
  }
  if (!changed) return;

  publish({
    ...state,
    messages: state.messages.map((row) =>
      row.id === messageId ? { ...row, translations } : row,
    ),
  });
}

export function setConnection(connection: ConnectionState): void {
  if (state.connection === connection) return;
  publish({ ...state, connection });
}

/**
 * One sentence group of a long message arrived (FR-48). Never shorten what the reader
 * already has: a late part is older news than the final translation.
 */
export function applyPartial(messageId: string, targetLang: string, text: string): void {
  const message = state.messages.find((row) => row.id === messageId);
  if (message === undefined) return;
  const current = message.translations[targetLang];
  // A failure is a verdict, not a draft: a late part must not bring the truncated text back.
  if (current?.status === 'failed') return;
  if (current !== undefined && current.text.length >= text.length) return;
  const translations = { ...message.translations, [targetLang]: { text, status: 'translated' as const } };
  publish({
    ...state,
    messages: state.messages.map((row) =>
      row.id === messageId ? { ...row, translations } : row,
    ),
  });
}

/** The owner changed a mute; my composer reads my own flag from this list (FR-46). */
export function setMemberMuted(userId: string, muted: boolean): void {
  if (!state.members.some((member) => member.userId === userId && member.muted !== muted)) return;
  publish({
    ...state,
    members: state.members.map((member) =>
      member.userId === userId ? { ...member, muted } : member,
    ),
  });
}

export function setError(error: string | null): void {
  publish({ ...state, error });
}

export function setBudgetWarning(budgetWarning: BudgetWarning | null): void {
  publish({ ...state, budgetWarning });
}

/** The signed-in user changed their name or language (FR-03). */
export function replaceSelf(user: UserDto): void {
  const members = state.members.map((member) =>
    member.userId === user.id
      ? { ...member, displayName: user.displayName, language: user.language }
      : member,
  );
  const presence = state.presence.map((entry) =>
    entry.userId === user.id
      ? { ...entry, displayName: user.displayName, language: user.language }
      : entry,
  );
  publish({ ...state, members, presence });
}

/** A rotated join code must reach the header and the next copy action (FR-10). */
export function setRoomCode(code: string): void {
  if (state.room === null) return;
  publish({ ...state, room: { ...state.room, code } });
}

export function resetChat(): void {
  publish(EMPTY);
}

/**
 * A message can arrive from someone who joined after our last member snapshot. Presence is
 * a live snapshot and carries the same name and language, so it is the fallback that keeps
 * a bubble from reading "Someone" until the next reload.
 */
function nameFor(members: MemberDto[], authorId: string): string {
  const member = members.find((entry) => entry.userId === authorId);
  if (member !== undefined) return member.displayName;
  const seen = state.presence.find((entry) => entry.userId === authorId);
  return seen?.displayName ?? 'Someone';
}

function languageFor(members: MemberDto[], authorId: string): string {
  const member = members.find((entry) => entry.userId === authorId);
  if (member !== undefined) return member.language;
  const seen = state.presence.find((entry) => entry.userId === authorId);
  return seen?.language ?? 'und';
}

export function findMemberName(members: MemberDto[], userId: string): string {
  return nameFor(members, userId);
}

export function findMemberLanguage(members: MemberDto[], userId: string): string {
  return languageFor(members, userId);
}
