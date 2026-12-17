/**
 * The persistence seam (02-RULES §3). Services depend on this interface, never on
 * Prisma, so the same business rules are testable without Postgres and a second
 * adapter cannot drift the rules.
 *
 * Records are the plain shapes the services need. They are not wire DTOs: dates stay
 * as `Date` and only `services/mappers.ts` converts them to ISO strings.
 */

import type { MemberRole, ProviderPreference, ReportReason } from '@babelbridge/shared';

export type UserRecord = {
  readonly id: string;
  readonly displayName: string;
  readonly language: string;
  readonly isGuest: boolean;
  readonly createdAt: Date;
  /** Last activity; the retention job uses it for guests (docs/07 §5). */
  readonly lastSeenAt: Date;
};

export type RoomRecord = {
  readonly id: string;
  readonly name: string;
  readonly code: string;
  readonly defaultLanguage: string;
  readonly ownerId: string;
  readonly createdAt: Date;
  /** The owner's translator choice; `default` follows the server's PROVIDER (6.6). */
  readonly provider: ProviderPreference;
};

export type MemberRecord = {
  readonly userId: string;
  readonly displayName: string;
  readonly language: string;
  readonly role: MemberRole;
  /** Highest `seq` this member has seen; 0 until the first read (Phase 6.7). */
  readonly lastReadSeq: number;
  /** The owner stopped this member from sending (Phase 6.5). */
  readonly muted: boolean;
};

/** One member's flag on one message, with the context the owner needs (Phase 6.5). */
export type ReportRecord = {
  readonly messageId: string;
  readonly messageText: string;
  readonly reporterId: string;
  readonly reporterName: string;
  readonly reason: ReportReason;
  readonly createdAt: Date;
};

export type MessageRecord = {
  readonly id: string;
  readonly roomId: string;
  readonly authorId: string;
  readonly clientId: string;
  readonly seq: number;
  readonly text: string;
  readonly detectedSourceLang: string | null;
  readonly createdAt: Date;
  /** Set when the author replaced the text (Phase 6.4); null means never edited. */
  readonly editedAt: Date | null;
};

/** One reader's flag that a translation is wrong, with what they read (Phase 6.6). */
export type TranslationReportRecord = {
  readonly messageId: string;
  readonly messageText: string;
  readonly targetLang: string;
  readonly translatedText: string;
  readonly reporterId: string;
  readonly reporterName: string;
  readonly createdAt: Date;
};

/** One replaced version of a message (Phase 6.4 gap); oldest first in a list. */
export type MessageEditRecord = {
  readonly text: string;
  readonly editedAt: Date;
};

export type SessionRecord = {
  readonly id: string;
  readonly createdAt: Date;
  readonly expiresAt: Date;
};

export type RoomForUser = {
  readonly room: RoomRecord;
  readonly role: MemberRole;
  readonly joinedAt: Date;
  /** Needed to compute the unread count without a second membership read (FR-36). */
  readonly lastReadSeq: number;
};

/** Derived from the original, never written back into it (G4, docs/07 §2.1). */
export type TranslationRecord = {
  readonly messageId: string;
  readonly targetLang: string;
  readonly text: string;
  readonly provider: string;
  readonly status: 'translated' | 'fallback';
};

export type NewMessage = {
  readonly id: string;
  readonly roomId: string;
  readonly authorId: string;
  readonly clientId: string;
  readonly seq: number;
  readonly text: string;
  readonly detectedSourceLang: string | null;
};

/**
 * `beforeSeq` and `afterSeq` are mutually exclusive. Results are always ascending by
 * `seq` (docs/06 §5.1); the "last N" query sorts descending internally and reverses.
 */
export type MessageQuery = {
  readonly beforeSeq?: number;
  readonly afterSeq?: number;
  readonly limit: number;
};

/** The login handle is unique; sign-up turns this into `HANDLE_TAKEN` (ADR-018). */
export class HandleTakenError extends Error {
  constructor() {
    super('handle already taken');
    this.name = 'HandleTakenError';
  }
}

/** Codes are unique; the create path retries with a new one (docs/06 §2.4). */
export class RoomCodeCollisionError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(`room code ${code} is already taken`);
    this.name = 'RoomCodeCollisionError';
    this.code = code;
  }
}

export type Store = {
  readonly kind: 'postgres' | 'memory';

  createUser(input: { displayName: string; language: string }): Promise<UserRecord>;
  getUser(id: string): Promise<UserRecord | null>;
  updateUser(
    id: string,
    patch: { displayName?: string; language?: string },
  ): Promise<UserRecord | null>;

  /** Room row and owner membership are created together or not at all. */
  createRoomWithOwner(input: {
    name: string;
    code: string;
    defaultLanguage: string;
    ownerId: string;
  }): Promise<RoomRecord>;
  findRoomByCode(code: string): Promise<RoomRecord | null>;
  findRoomById(id: string): Promise<RoomRecord | null>;

  /** Idempotent: joining twice never creates a second row (docs/06 §2.5). */
  addMember(roomId: string, userId: string, role: MemberRole): Promise<void>;
  findMembership(roomId: string, userId: string): Promise<MemberRole | null>;
  /** Leaving is idempotent: removing a non-member is not an error (FR-08). */
  removeMember(roomId: string, userId: string): Promise<void>;
  listMembers(roomId: string): Promise<MemberRecord[]>;
  countMembers(roomId: string): Promise<number>;
  listRoomsForUser(userId: string): Promise<RoomForUser[]>;

  /** Owner-only rotation; the old code stops resolving immediately (FR-10). */
  rotateRoomCode(roomId: string, code: string): Promise<RoomRecord>;

  /* ── Room translator (Phase 6.6) ──────────────────────────────────────────── */

  /** Null when the room is gone; the caller has already checked ownership. */
  setRoomProvider(roomId: string, provider: ProviderPreference): Promise<RoomRecord | null>;

  /* ── Room glossary (Phase 6.2) ──────────────────────────────────────────── */

  /** True when the owner stopped this member from sending (FR-46). */
  isMuted(roomId: string, userId: string): Promise<boolean>;
  /** Sets the flag; null when the user is not a member, so a stranger learns nothing. */
  setMuted(roomId: string, userId: string, muted: boolean): Promise<boolean | null>;

  /** One flag per member per message: a second report is the same row (FR-45). */
  saveReport(input: {
    messageId: string;
    reporterId: string;
    reason: ReportReason;
  }): Promise<void>;
  /** Newest first, for the room owner (FR-45). */
  listReports(roomId: string): Promise<ReportRecord[]>;

  /**
   * One flag per reader, language and message; a repeat flag is the same row (6.6).
   * The translation itself stays as stored: a report is a signal, not a rewrite.
   */
  saveTranslationReport(input: {
    messageId: string;
    targetLang: string;
    reporterId: string;
  }): Promise<void>;
  /** Every flagged translation in this room, newest first, for the owner (6.6). */
  listTranslationReports(roomId: string): Promise<TranslationReportRecord[]>;

  /** The room's own terms, in the owner's spelling, alphabetical (FR-44). */
  listGlossaryTerms(roomId: string): Promise<string[]>;
  /** Replaces the whole list and returns what is now stored. */
  replaceGlossaryTerms(roomId: string, terms: readonly string[]): Promise<string[]>;

  /* ── Accounts (Phase 6.3, ADR-018) ───────────────────────────────────────── */

  /** The login lookup: handle → user plus the stored credential hashes. */
  findAuthUser(handle: string): Promise<{
    user: UserRecord;
    passphraseHash: string;
    /** Null for an account made before recovery codes existed. */
    recoveryCodeHash: string | null;
  } | null>;
  /** Adds or replaces credentials on an existing row; a guest keeps its rooms. */
  setAccount(
    userId: string,
    input: { handle: string; passphraseHash: string; recoveryCodeHash: string },
  ): Promise<void>;
  /** Recovery: both secrets change together, so no window exists with one of them stale. */
  updateCredentials(
    userId: string,
    input: { passphraseHash: string; recoveryCodeHash: string },
  ): Promise<void>;

  createSession(userId: string, expiresAt: Date): Promise<string>;
  /** False when the session is missing, expired or revoked — the verify path. */
  isSessionActive(sessionId: string): Promise<boolean>;
  /** Sign out everywhere (ADR-018). */
  revokeUserSessions(userId: string): Promise<void>;
  /** The user's live sign-ins, newest first (Phase 6.3 follow-up). */
  listSessions(userId: string): Promise<SessionRecord[]>;
  /** Revokes one session of that user. False when it is not theirs, gone or revoked. */
  revokeSession(userId: string, sessionId: string): Promise<boolean>;

  /**
   * Monotonic per member: a lower value never overwrites a higher one, so a stale tab
   * cannot un-read messages. Returns the value now stored (Phase 6.7).
   */
  setLastRead(roomId: string, userId: string, upToSeq: number): Promise<number>;

  /**
   * `created: false` means the `(authorId, clientId)` uniqueness backstop caught a
   * duplicate and the returned record is the original (docs/07 §3.1).
   */
  createMessage(input: NewMessage): Promise<{ record: MessageRecord; created: boolean }>;
  /**
   * Author-scoped hard delete (Phase 6.4). The author check is part of the query, so a
   * caller can never remove someone else's row. Translations go with it. Null when the
   * row is absent or belongs to another author.
   */
  deleteMessage(input: { messageId: string; authorId: string }): Promise<MessageRecord | null>;
  /**
   * Replaces the text of the author's own message (Phase 6.4). Translations of the old
   * text are removed in the same write, so the re-fan-out can store fresh rows. Null when
   * the row is absent or belongs to another author.
   */
  updateMessageText(input: {
    messageId: string;
    authorId: string;
    text: string;
    editedAt: Date;
  }): Promise<MessageRecord | null>;
  /** Every replaced version of one message, oldest first (Phase 6.4 gap). */
  listMessageEdits(messageId: string): Promise<MessageEditRecord[]>;
  findMessageByClientId(authorId: string, clientId: string): Promise<MessageRecord | null>;
  findMessageById(id: string): Promise<MessageRecord | null>;
  listMessages(roomId: string, query: MessageQuery): Promise<MessageRecord[]>;
  maxSeq(roomId: string): Promise<number>;

  /* ── Retention (Phase 6.9, docs/07 §5) ───────────────────────────────────── */

  /**
   * Removes up to `limit` messages older than `cutoff`, newest-first is irrelevant.
   * Returns how many went; the caller loops until it gets fewer than `limit`, so one
   * run never holds a long transaction on `messages`.
   */
  deleteMessagesBefore(cutoff: Date, limit: number): Promise<number>;
  /** Marks rooms with no messages, older than `olderThan`; returns how many changed. */
  archiveRoomsWithoutMessages(olderThan: Date, archivedAt: Date): Promise<number>;
  /** Deletes rooms archived before `cutoff`, with everything that cascades from them. */
  deleteArchivedRoomsBefore(cutoff: Date): Promise<number>;
  /** Deletes guest users last seen before `cutoff` who never wrote a message. */
  deleteGuestsBefore(cutoff: Date): Promise<number>;

  /** First write wins: a translation is immutable once stored (docs/07 §10.4). */
  saveTranslation(input: TranslationRecord): Promise<void>;
  /** Only the caller's language, keyed by message id — history stays small (docs/06 §2.7). */
  listTranslations(
    messageIds: readonly string[],
    targetLang: string,
  ): Promise<Map<string, TranslationRecord>>;

  close(): Promise<void>;
};

/**
 * Per-room monotonic ordering. Redis `INCR` in production; a counter in dev.
 * `seed` is only called when the counter is absent, so a Redis flush reseeds from
 * Postgres instead of replaying `seq` values (docs/07 §3.2).
 */
export type SequencePort = {
  next(roomId: string, seed: () => Promise<number>): Promise<number>;
};

/** Fast path for idempotency. Postgres' unique index remains the real guarantee. */
export type IdempotencyPort = {
  find(userId: string, clientId: string): Promise<string | null>;
  remember(userId: string, clientId: string, messageId: string): Promise<void>;
};
