/**
 * Server → client payload shapes and socket event maps (docs/06-API-CONTRACT.md).
 *
 * These are *output* contracts: the server builds them, the client renders them. They
 * are derived from the Zod schemas where a schema exists, so a wire change lands in one
 * place (G1). Inbound payloads never use these types — they are parsed as `unknown`.
 */

import type { ErrorCode } from './errors.js';
import type { ProviderPreference } from './limits.js';

export const MEMBER_ROLES = ['owner', 'member'] as const;
export type MemberRole = (typeof MEMBER_ROLES)[number];

export type UserDto = {
  readonly id: string;
  readonly displayName: string;
  readonly language: string;
  readonly isGuest: boolean;
};

export type SessionUser = {
  readonly id: string;
  readonly displayName: string;
  readonly language: string;
  readonly isGuest: boolean;
  /** The `sid` claim of an account token, so a route can mark the current device. */
  readonly sessionId?: string;
};

export type RoomSummaryDto = {
  readonly id: string;
  readonly name: string;
  readonly code: string;
  readonly defaultLanguage: string;
  readonly ownerId: string;
  readonly createdAt: string;
  readonly memberCount: number;
  /** `default` follows the server's PROVIDER; another value names a vendor (Phase 6.6). */
  readonly provider: ProviderPreference;
};

export type MemberDto = {
  readonly userId: string;
  readonly displayName: string;
  readonly language: string;
  readonly role: MemberRole;
  /** Highest `seq` this member has seen in the room; 0 until the first read (6.7). */
  readonly lastReadSeq: number;
  /** The owner stopped this member from sending (FR-46, Phase 6.5). */
  readonly muted: boolean;
};

/** docs/06 §4 — the client must render all six. */
export const TRANSLATION_STATUSES = [
  'translated',
  'cached',
  'same',
  'fallback',
  'failed',
  'budget_exhausted',
] as const;
export type TranslationStatus = (typeof TRANSLATION_STATUSES)[number];

export type TranslationDto = {
  readonly text: string;
  readonly status: TranslationStatus;
  readonly provider?: string;
};

export type MessageDto = {
  readonly id: string;
  readonly roomId: string;
  readonly authorId: string;
  readonly seq: number;
  readonly text: string;
  readonly detectedSourceLang: string | null;
  readonly createdAt: string;
  /** Set when the author replaced the text (6.4); null means never edited. */
  readonly editedAt: string | null;
  readonly translations: Record<string, TranslationDto>;
};

export type GuestSessionDto = {
  readonly token: string;
  readonly expiresAt: string;
  readonly user: UserDto;
};

/** Accounts and guests return the same shape; only `user.isGuest` differs (ADR-018). */
export type SessionDto = GuestSessionDto;

/**
 * Sign-up, claim and recovery answer with one extra field: the recovery code. It is
 * shown once and is never stored in clear text (Phase 6.3 follow-up).
 */
export type AccountSessionDto = SessionDto & {
  readonly recoveryCode: string;
};

/**
 * One live sign-in of the caller's account (Phase 6.3 follow-up). `sid` is the session
 * row's id; `current` marks the session that made the request.
 */
export type SessionInfoDto = {
  readonly sid: string;
  readonly createdAt: string;
  /** True for the session that made the request, so the client does not offer it. */
  readonly current: boolean;
};

export type RoomMembershipDto = {
  readonly id: string;
  readonly name: string;
  readonly code: string;
  readonly role: MemberRole;
  readonly joinedAt: string;
  /** `MAX(seq) - lastReadSeq`, never negative; 0 means you are caught up (FR-36). */
  readonly unreadCount: number;
};

export type MeDto = {
  readonly user: UserDto;
  readonly rooms: RoomMembershipDto[];
};

export type RoomMembersDto = {
  readonly room: RoomSummaryDto;
  readonly members: MemberDto[];
};

export type MessagePageDto = {
  readonly messages: MessageDto[];
  readonly hasMore: boolean;
  readonly nextBeforeSeq: number | null;
};

/** A member plus whether they have a live socket in this room (FR-31). */
export type PresenceMemberDto = {
  readonly userId: string;
  readonly displayName: string;
  readonly language: string;
  readonly online: boolean;
};

export type TypingUpdateDto = {
  readonly roomId: string;
  readonly userId: string;
  readonly displayName: string;
  readonly isTyping: boolean;
};

export type TranslateMessageResultDto = {
  readonly messageId: string;
  readonly targetLang: string;
  readonly text: string;
  readonly status: TranslationStatus;
  readonly provider?: string;
};

export type RoomJoinResultDto = RoomMembersDto & {
  readonly messages: MessageDto[];
  readonly lastSeq: number;
};

/** Why a member flagged a message (FR-45, Phase 6.5). */
export const REPORT_REASONS = ['spam', 'abuse', 'offensive', 'other'] as const;
export type ReportReason = (typeof REPORT_REASONS)[number];

/** One flag, as the room owner sees it. */
export type MessageReportDto = {
  readonly messageId: string;
  readonly messageText: string;
  readonly reporterId: string;
  readonly reporterName: string;
  readonly reason: ReportReason;
  readonly createdAt: string;
};

export type RoomReportsDto = {
  readonly reports: MessageReportDto[];
};

/** The new mute state of one member, after the owner changed it (FR-46). */
export type MemberMuteDto = {
  readonly userId: string;
  readonly muted: boolean;
};

/** The room's own terms, which are never translated (FR-44, Phase 6.2). */
export type RoomGlossaryDto = {
  readonly terms: string[];
};

/**
 * The room's translator choice (Phase 6.6). `available` is what this server can actually
 * reach, so the owner is never offered a vendor that would fail every message.
 */
export type RoomSettingsDto = {
  readonly provider: ProviderPreference;
  readonly available: ProviderPreference[];
};

/** One reader's flag that a translation is wrong, as the owner sees it (Phase 6.6). */
export type TranslationReportDto = {
  readonly messageId: string;
  readonly messageText: string;
  readonly targetLang: string;
  readonly translatedText: string;
  readonly reporterId: string;
  readonly reporterName: string;
  readonly createdAt: string;
};

export type RoomTranslationReportsDto = {
  readonly reports: TranslationReportDto[];
};

/** One replaced version of a message, oldest first in the list (FR-43). */
export type MessageEditDto = {
  readonly text: string;
  readonly editedAt: string;
};

export type MessageEditsDto = {
  readonly edits: MessageEditDto[];
};

export type EditMessageResultDto = {
  /** The stored row after the edit: new text, `editedAt` set, translations empty. */
  readonly message: MessageDto;
};

export type DeleteMessageResultDto = {
  readonly messageId: string;
  readonly roomId: string;
  /** The removed row's place in the room; the gap is never reused. */
  readonly seq: number;
};

export type SendMessageResultDto = {
  readonly messageId: string;
  readonly seq: number;
  readonly serverAt: string;
  readonly duplicate: boolean;
};

/** Ack envelope, `docs/06 §3.2`. Every client→server event answers with this. */
export type Ack<T> =
  | { readonly ok: true; readonly data: T }
  | {
      readonly ok: false;
      readonly error: {
        readonly code: ErrorCode;
        readonly message: string;
        readonly requestId?: string;
        readonly details?: Record<string, unknown>;
      };
    };

export type AckCallback<T> = (response: Ack<T>) => void;

/**
 * Inbound payloads are `unknown` on purpose: the handler parses them with the shared
 * strict schema before touching anything (G2). Typing them here would suggest trust.
 */
export type ClientToServerEvents = {
  'room:join': (payload: unknown, ack: AckCallback<RoomJoinResultDto>) => void;
  'room:leave': (payload: unknown, ack: AckCallback<{ readonly left: true }>) => void;
  'message:send': (payload: unknown, ack: AckCallback<SendMessageResultDto>) => void;
  /** Author-only. The row and its translations are removed (Phase 6.4). */
  'message:delete': (payload: unknown, ack: AckCallback<DeleteMessageResultDto>) => void;
  /** Author-only. Replaces the text and re-fans out translations (Phase 6.4). */
  'message:edit': (payload: unknown, ack: AckCallback<EditMessageResultDto>) => void;
  'message:translate': (payload: unknown, ack: AckCallback<TranslateMessageResultDto>) => void;
  'typing:start': (payload: unknown, ack: AckCallback<{ readonly ok: true }>) => void;
  'typing:stop': (payload: unknown, ack: AckCallback<{ readonly ok: true }>) => void;
  'presence:heartbeat': (payload: unknown, ack: AckCallback<{ readonly ttlSec: number }>) => void;
  /** Reports the highest `seq` this reader has seen; never echoed to them (6.7). */
  'room:read': (payload: unknown, ack: AckCallback<{ readonly upToSeq: number }>) => void;
};

export type ServerToClientEvents = {
  'message:new': (payload: { readonly message: MessageDto }) => void;
  /** The author replaced the text; the client drops its stale translations (6.4). */
  'message:edited': (payload: { readonly message: MessageDto }) => void;
  /** The message is gone for every reader; the client removes the bubble (6.4). */
  'message:deleted': (payload: {
    readonly messageId: string;
    readonly roomId: string;
    readonly seq: number;
  }) => void;
  'message:translated': (payload: {
    readonly messageId: string;
    readonly roomId: string;
    readonly translations: Record<string, TranslationDto>;
    /** Per-language failures; the client shows the original for those. */
    readonly failed?: Record<string, { readonly code: ErrorCode }>;
  }) => void;
  /**
   * The first sentences of a long message, before the whole translation (FR-48). Additive:
   * a client that ignores this event still gets everything from `message:translated`.
   */
  'message:partial': (payload: {
    readonly messageId: string;
    readonly roomId: string;
    readonly targetLang: string;
    /** The translated text so far, not the new part alone. */
    readonly text: string;
  }) => void;
  /** Full snapshot, never a delta (docs/06 §3.4). */
  'presence:update': (payload: {
    readonly roomId: string;
    readonly members: PresenceMemberDto[];
  }) => void;
  'typing:update': (payload: TypingUpdateDto) => void;
  /** Another member has seen up to `upToSeq`; the store only moves this forward (6.7). */
  'room:read': (payload: {
    readonly roomId: string;
    readonly userId: string;
    readonly upToSeq: number;
  }) => void;
  'usage:warning': (payload: {
    readonly scope: 'user' | 'global';
    readonly usedChars: number;
    readonly capChars: number;
    readonly resetsAt: string;
  }) => void;
  /** Server lifecycle and degraded-mode notices (docs/06 §3.4). */
  'system:notice': (payload: {
    readonly level: 'info' | 'warn';
    readonly code: 'SERVER_RESTARTING' | 'TRANSLATION_DEGRADED' | 'BUDGET_PAUSED';
    readonly message: string;
  }) => void;
  'system:error': (payload: {
    readonly code: ErrorCode;
    readonly message: string;
    readonly requestId?: string;
  }) => void;
};

export type InterServerEvents = Record<string, never>;

export type SocketData = {
  user: SessionUser;
};
