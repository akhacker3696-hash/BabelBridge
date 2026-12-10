/**
 * Record → DTO conversion. The only place dates become ISO strings and BigInt became
 * a number, so the wire shape cannot drift between REST and socket paths (G1).
 */

import type {
  MemberDto,
  MessageDto,
  RoomSummaryDto,
  SessionUser,
  TranslationDto,
  UserDto,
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

export function toRoomSummary(room: RoomRecord, memberCount: number): RoomSummaryDto {
  return {
    id: room.id,
    name: room.name,
    code: room.code,
    defaultLanguage: room.defaultLanguage,
    ownerId: room.ownerId,
    createdAt: room.createdAt.toISOString(),
    memberCount,
  };
}

export function toMemberDto(member: MemberRecord): MemberDto {
  return {
    userId: member.userId,
    displayName: member.displayName,
    language: member.language,
    role: member.role,
    lastReadSeq: member.lastReadSeq,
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
