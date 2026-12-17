/**
 * Record → DTO conversion. The only place dates become ISO strings and BigInt became
 * a number, so the wire shape cannot drift between REST and socket paths (G1).
 */

import {
  PROVIDER_PREFERENCES,
  REPORT_REASONS,
  type MemberDto,
  type MessageDto,
  type ProviderPreference,
  type ReportReason,
  type RoomSummaryDto,
  type SessionUser,
  type TranslationDto,
  type UserDto,
} from '@babelbridge/shared';
import type {
  MemberRecord,
  MessageRecord,
  RoomRecord,
  TranslationRecord,
  UserRecord,
} from '../store/ports.js';

export function toUserDto(user: UserRecord): UserDto {
  return {
    id: user.id,
    displayName: user.displayName,
    language: user.language,
    isGuest: user.isGuest,
  };
}

export function toSessionUser(user: UserRecord): SessionUser {
  return {
    id: user.id,
    displayName: user.displayName,
    language: user.language,
    isGuest: user.isGuest,
  };
}

/** A stored vendor name this build no longer knows falls back to the server default. */
export function toProviderPreference(value: string): ProviderPreference {
  return PROVIDER_PREFERENCES.includes(value as ProviderPreference)
    ? (value as ProviderPreference)
    : 'default';
}

export function toRoomSummary(room: RoomRecord, memberCount: number): RoomSummaryDto {
  return {
    id: room.id,
    name: room.name,
    code: room.code,
    defaultLanguage: room.defaultLanguage,
    ownerId: room.ownerId,
    createdAt: room.createdAt.toISOString(),
    memberCount,
    provider: room.provider,
  };
}

/** A stored reason the enum no longer knows is 'other', never an unbranded string. */
export function toReportReason(value: string): ReportReason {
  return REPORT_REASONS.includes(value as ReportReason) ? (value as ReportReason) : 'other';
}

export function toMemberDto(member: MemberRecord): MemberDto {
  return {
    userId: member.userId,
    displayName: member.displayName,
    language: member.language,
    role: member.role,
    lastReadSeq: member.lastReadSeq,
    muted: member.muted,
  };
}

/**
 * `translation` is the row for the caller's language only; other languages are derived
 * on demand (docs/06 §2.7). The original is always sent verbatim (G4).
 */
export function toMessageDto(record: MessageRecord, translation?: TranslationRecord): MessageDto {
  const translations: Record<string, TranslationDto> = {};
  if (translation !== undefined) {
    translations[translation.targetLang] = {
      text: translation.text,
      status: translation.status,
      provider: translation.provider,
    };
  }

  return {
    id: record.id,
    roomId: record.roomId,
    authorId: record.authorId,
    seq: record.seq,
    text: record.text,
    detectedSourceLang: record.detectedSourceLang,
    createdAt: record.createdAt.toISOString(),
    editedAt: record.editedAt === null ? null : record.editedAt.toISOString(),
    translations,
  };
}
