/**
 * The persistence seam (02-RULES §3). Services depend on this interface, never on
 * Prisma, so the same business rules are testable without Postgres and a second
 * adapter cannot drift the rules.
 *
 * Records are the plain shapes the services need. They are not wire DTOs: dates stay
 * as `Date` and only `services/mappers.ts` converts them to ISO strings.
 */

import type { MemberRole } from '@babelbridge/shared';

export type UserRecord = {
  readonly id: string;
  readonly displayName: string;
  readonly language: string;
  readonly isGuest: boolean;
  readonly createdAt: Date;
};

export type RoomRecord = {
  readonly id: string;
  readonly name: string;
  readonly code: string;
  readonly defaultLanguage: string;
  readonly ownerId: string;
  readonly createdAt: Date;
};

export type MemberRecord = {
  readonly userId: string;
  readonly displayName: string;
  readonly language: string;
  readonly role: MemberRole;
  /** Highest `seq` this member has seen; 0 until the first read (Phase 6.7). */
  readonly lastReadSeq: number;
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
  findMessageByClientId(authorId: string, clientId: string): Promise<MessageRecord | null>;
  findMessageById(id: string): Promise<MessageRecord | null>;
  listMessages(roomId: string, query: MessageQuery): Promise<MessageRecord[]>;
  maxSeq(roomId: string): Promise<number>;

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
