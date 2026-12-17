/**
 * Rooms: create with an unambiguous code, join by code, read for members (FR-05, FR-06,
 * FR-11). Authorization lives here so both transports get the same answer (02-RULES §3).
 */

import { randomInt } from 'node:crypto';
import {
  AppError,
  DEFAULT_LANGUAGE,
  MAX_ROOM_MEMBERS,
  ROOM_CODE_ALPHABET,
  ROOM_CODE_LENGTH,
  type CreateRoomInput,
  type MemberDto,
  type MemberMuteDto,
  type MemberRole,
  type ReportReason,
  type RoomMembersDto,
  type RoomReportsDto,
  type RoomSummaryDto,
} from '@babelbridge/shared';
import { RoomCodeCollisionError, type Store } from '../store/ports.js';
import { toMemberDto, toRoomSummary } from './mappers.js';

const CODE_ATTEMPTS = 5;

/** ~40 bits from a 32-char alphabet with no `0/O/1/I` to misread (05-SECURITY C-05). */
export function generateRoomCode(): string {
  let code = '';
  for (let index = 0; index < ROOM_CODE_LENGTH; index += 1) {
    code += ROOM_CODE_ALPHABET.charAt(randomInt(0, ROOM_CODE_ALPHABET.length));
  }
  return code;
}

export type RoomService = {
  create(userId: string, input: CreateRoomInput): Promise<RoomSummaryDto>;
  joinByCode(userId: string, code: string): Promise<RoomMembersDto>;
  getForMember(userId: string, roomId: string): Promise<RoomMembersDto>;
  requireMember(userId: string, roomId: string): Promise<MemberRole>;
  /**
   * The member snapshot, without a caller check. Transport-only: presence broadcasts and
   * fan-out need the room's members after the caller has stopped being one of them.
   */
  listMembers(roomId: string): Promise<MemberDto[]>;
  /** Idempotent: leaving twice is not an error, and it never deletes the room. */
  leave(userId: string, roomId: string): Promise<void>;
  /** Owner-only. The old code stops resolving as soon as this resolves (FR-10). */
  rotateCode(userId: string, roomId: string): Promise<string>;
  /**
   * Moves this member's read marker forward, clamped to the room's newest `seq`.
   * Returns the stored value; a lower request changes nothing (Phase 6.7).
   */
  markRead(userId: string, roomId: string, upToSeq: number): Promise<number>;
  /** Owner-only: stops or allows one member's messages (FR-46). */
  setMemberMuted(
    userId: string,
    roomId: string,
    targetId: string,
    muted: boolean,
  ): Promise<MemberMuteDto>;
  /** Any member flags one message; a repeat flag changes nothing (FR-45). */
  reportMessage(
    userId: string,
    roomId: string,
    messageId: string,
    reason: ReportReason,
  ): Promise<void>;
  /** Owner-only: every flag in this room, newest first (FR-45). */
  listReports(userId: string, roomId: string): Promise<RoomReportsDto>;
};

export function createRoomService(deps: {
  store: Store;
  generateCode?: () => string;
}): RoomService {
  const { store } = deps;
  const generateCode = deps.generateCode ?? generateRoomCode;

  const requireMember = async (userId: string, roomId: string): Promise<MemberRole> => {
    const role = await store.findMembership(roomId, userId);
    if (role === null) throw new AppError('ROOM_NOT_MEMBER');
    return role;
  };

  const getForMember = async (userId: string, roomId: string): Promise<RoomMembersDto> => {
    const room = await store.findRoomById(roomId);
    if (room === null) throw new AppError('ROOM_NOT_FOUND');
    if ((await store.findMembership(roomId, userId)) === null) {
      throw new AppError('ROOM_NOT_MEMBER');
    }

    const [members, memberCount] = await Promise.all([
      store.listMembers(roomId),
      store.countMembers(roomId),
    ]);
    return { room: toRoomSummary(room, memberCount), members: members.map(toMemberDto) };
  };

  return {
    async create(userId, input) {
      const defaultLanguage = input.defaultLanguage ?? DEFAULT_LANGUAGE;

      for (let attempt = 0; attempt < CODE_ATTEMPTS; attempt += 1) {
        const code = generateCode();
        try {
          const room = await store.createRoomWithOwner({
            name: input.name,
            code,
            defaultLanguage,
            ownerId: userId,
          });
          return toRoomSummary(room, 1);
        } catch (error) {
          // A collision is expected at scale; anything else is a real failure.
          if (error instanceof RoomCodeCollisionError) continue;
          throw error;
        }
      }

      throw new AppError('INTERNAL', 'Could not allocate a room code. Try again.');
    },

    async joinByCode(userId, code) {
      const room = await store.findRoomByCode(code);
      if (room === null) throw new AppError('ROOM_NOT_FOUND');

      // A member who is already in keeps their seat, even when the room is full: a rejoin
      // is not a new membership, and the owner must not lock themselves out (FR-47).
      if ((await store.findMembership(room.id, userId)) === null) {
        if ((await store.countMembers(room.id)) >= MAX_ROOM_MEMBERS) {
          throw new AppError('ROOM_FULL');
        }
      }

      // Idempotent upsert; the owner keeps `owner` and cannot be demoted by rejoining.
      await store.addMember(room.id, userId, room.ownerId === userId ? 'owner' : 'member');
      return getForMember(userId, room.id);
    },

    getForMember,

    requireMember,

    async listMembers(roomId) {
      return (await store.listMembers(roomId)).map(toMemberDto);
    },

    async leave(userId, roomId) {
      const room = await store.findRoomById(roomId);
      if (room === null) throw new AppError('ROOM_NOT_FOUND');
      // Authorization first: a stranger must not learn from a 204 that the room exists.
      await requireMember(userId, roomId);
      await store.removeMember(roomId, userId);
    },

    async rotateCode(userId, roomId) {
      const room = await store.findRoomById(roomId);
      if (room === null) throw new AppError('ROOM_NOT_FOUND');
      if (room.ownerId !== userId) throw new AppError('FORBIDDEN');

      for (let attempt = 0; attempt < CODE_ATTEMPTS; attempt += 1) {
        try {
          const rotated = await store.rotateRoomCode(roomId, generateCode());
          return rotated.code;
        } catch (error) {
          if (error instanceof RoomCodeCollisionError) continue;
          throw error;
        }
      }

      throw new AppError('INTERNAL', 'Could not allocate a room code. Try again.');
    },

    async setMemberMuted(userId, roomId, targetId, muted) {
      const room = await store.findRoomById(roomId);
      if (room === null) throw new AppError('ROOM_NOT_FOUND');

      const role = await store.findMembership(roomId, userId);
      if (role === null) throw new AppError('ROOM_NOT_MEMBER');
      if (role !== 'owner') throw new AppError('FORBIDDEN');
      // Nobody mutes themselves: that is a sign-out or a leave, not moderation.
      if (targetId === userId) throw new AppError('FORBIDDEN', 'You cannot mute yourself.');

      const applied = await store.setMuted(roomId, targetId, muted);
      // Not a member: say so, and reveal nothing about users who were never here.
      if (applied === null) throw new AppError('MEMBER_NOT_FOUND');
      return { userId: targetId, muted: applied };
    },

    async reportMessage(userId, roomId, messageId, reason) {
      await requireMember(userId, roomId);

      const record = await store.findMessageById(messageId);
      // Another room's message answers "not found": its existence is not ours to reveal.
      if (record === null || record.roomId !== roomId) throw new AppError('MESSAGE_NOT_FOUND');
      if (record.authorId === userId) {
        throw new AppError('FORBIDDEN', 'You cannot report your own message.');
      }

      await store.saveReport({ messageId, reporterId: userId, reason });
    },

    async listReports(userId, roomId) {
      const room = await store.findRoomById(roomId);
      if (room === null) throw new AppError('ROOM_NOT_FOUND');
      // A member who is not the owner gets the same answer as a stranger: no list exists
      // for them, and the room's owner is not something they need to learn from an error.
      if (room.ownerId !== userId) throw new AppError('FORBIDDEN');

      const reports = await store.listReports(roomId);
      return {
        reports: reports.map((report) => ({
          messageId: report.messageId,
          messageText: report.messageText,
          reporterId: report.reporterId,
          reporterName: report.reporterName,
          reason: report.reason,
          createdAt: report.createdAt.toISOString(),
        })),
      };
    },

    async markRead(userId, roomId, upToSeq) {
      await requireMember(userId, roomId);
      // A client may be ahead of the server after a lost message; clamp instead of
      // storing a number that would mark unseen messages as read.
      const max = await store.maxSeq(roomId);
      const target = Math.max(0, Math.min(upToSeq, max));
      return store.setLastRead(roomId, userId, target);
    },
  };
}
