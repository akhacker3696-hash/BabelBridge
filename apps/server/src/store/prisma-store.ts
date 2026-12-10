/**
 * Prisma implementation of the Store port. Postgres is the source of truth (ADR-007).
 *
 * Two invariants are enforced by the database, not by this file:
 *   - one message per `(authorId, clientId)`  → unique index
 *   - one message per `(roomId, seq)`         → unique index
 * Both surface as P2002 and are translated into the contract's behaviour here.
 */

import { Prisma, PrismaClient } from '@prisma/client';
import type { Logger } from '../logger.js';
import {
  HandleTakenError,
  RoomCodeCollisionError,
  type MessageQuery,
  type MessageRecord,
  type NewMessage,
  type RoomForUser,
  type Store,
  type TranslationRecord,
} from './ports.js';

const MESSAGE_SELECT = {
  id: true,
  roomId: true,
  authorId: true,
  clientId: true,
  seq: true,
  text: true,
  detectedSourceLang: true,
  createdAt: true,
  editedAt: true,
} as const;

type MessageRow = {
  id: string;
  roomId: string;
  authorId: string;
  clientId: string;
  seq: bigint;
  text: string;
  detectedSourceLang: string | null;
  createdAt: Date;
  editedAt: Date | null;
};

function toMessageRecord(row: MessageRow): MessageRecord {
  return {
    id: row.id,
    roomId: row.roomId,
    authorId: row.authorId,
    clientId: row.clientId,
    // BigInt on the wire is a JSON hazard; per-room seq fits a double for any real room.
    seq: Number(row.seq),
    text: row.text,
    detectedSourceLang: row.detectedSourceLang,
    createdAt: row.createdAt,
    editedAt: row.editedAt,
  };
}

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

/** The column is a string; only our two values are meaningful. */
function toTranslationStatus(value: string): TranslationRecord['status'] {
  return value === 'fallback' ? 'fallback' : 'translated';
}

export function createPrismaStore(prisma: PrismaClient, logger: Logger): Store {
  const findMessageById = async (id: string): Promise<MessageRecord | null> => {
    const row = await prisma.message.findUnique({ where: { id }, select: MESSAGE_SELECT });
    return row === null ? null : toMessageRecord(row);
  };

  return {
    kind: 'postgres',

    async createUser(input) {
      return prisma.user.create({
        data: { displayName: input.displayName, language: input.language },
        select: { id: true, displayName: true, language: true, isGuest: true, createdAt: true },
      });
    },

    async getUser(id) {
      return prisma.user.findUnique({
        where: { id },
        select: { id: true, displayName: true, language: true, isGuest: true, createdAt: true },
      });
    },

    async updateUser(id, patch) {
      const data: Prisma.UserUpdateInput = {};
      if (patch.displayName !== undefined) data.displayName = patch.displayName;
      if (patch.language !== undefined) data.language = patch.language;
      if (Object.keys(data).length === 0) return this.getUser(id);
      try {
        return await prisma.user.update({
          where: { id },
          data,
          select: { id: true, displayName: true, language: true, isGuest: true, createdAt: true },
        });
      } catch (error) {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
          return null;
        }
        throw error;
      }
    },

    async createRoomWithOwner(input) {
      try {
        return await prisma.$transaction(async (tx) => {
          const room = await tx.room.create({
            data: {
              name: input.name,
              code: input.code,
              defaultLanguage: input.defaultLanguage,
              ownerId: input.ownerId,
            },
            select: {
              id: true,
              name: true,
              code: true,
              defaultLanguage: true,
              ownerId: true,
              createdAt: true,
            },
          });
          await tx.roomMember.create({
            data: { roomId: room.id, userId: input.ownerId, role: 'owner' },
          });
          return room;
        });
      } catch (error) {
        if (isUniqueViolation(error)) throw new RoomCodeCollisionError(input.code);
        throw error;
      }
    },

    async findRoomByCode(code) {
      return prisma.room.findUnique({
        where: { code },
        select: {
          id: true,
          name: true,
          code: true,
          defaultLanguage: true,
          ownerId: true,
          createdAt: true,
        },
      });
    },

    async findRoomById(id) {
      return prisma.room.findUnique({
        where: { id },
        select: {
          id: true,
          name: true,
          code: true,
          defaultLanguage: true,
          ownerId: true,
          createdAt: true,
        },
      });
    },

    async addMember(roomId, userId, role) {
      // Upsert rather than create: joining twice is a 200, not a 500 (FR-06).
      await prisma.roomMember.upsert({
        where: { roomId_userId: { roomId, userId } },
        create: { roomId, userId, role },
        update: {},
      });
    },

    async findMembership(roomId, userId) {
      const row = await prisma.roomMember.findUnique({
        where: { roomId_userId: { roomId, userId } },
        select: { role: true },
      });
      return row?.role ?? null;
    },

    async removeMember(roomId, userId) {
      await prisma.roomMember.deleteMany({ where: { roomId, userId } });
    },

    async findAuthUser(handle) {
      const row = await prisma.user.findUnique({
        where: { handle },
        select: {
          id: true,
          displayName: true,
          language: true,
          isGuest: true,
          createdAt: true,
          passphraseHash: true,
          recoveryCodeHash: true,
        },
      });
      if (row === null || row.passphraseHash === null) return null;
      return {
        user: {
          id: row.id,
          displayName: row.displayName,
          language: row.language,
          isGuest: row.isGuest,
          createdAt: row.createdAt,
        },
        passphraseHash: row.passphraseHash,
        recoveryCodeHash: row.recoveryCodeHash,
      };
    },

    async setAccount(userId, input) {
      try {
        await prisma.user.update({
          where: { id: userId },
          data: {
            handle: input.handle,
            passphraseHash: input.passphraseHash,
            recoveryCodeHash: input.recoveryCodeHash,
            isGuest: false,
          },
        });
      } catch (error) {
        if (isUniqueViolation(error)) throw new HandleTakenError();
        throw error;
      }
    },

    async updateCredentials(userId, input) {
      await prisma.user.update({
        where: { id: userId },
        data: { passphraseHash: input.passphraseHash, recoveryCodeHash: input.recoveryCodeHash },
      });
    },

    async createSession(userId, expiresAt) {
      const row = await prisma.session.create({
        data: { userId, expiresAt },
        select: { id: true },
      });
      return row.id;
    },

    async isSessionActive(sessionId) {
      const row = await prisma.session.findUnique({
        where: { id: sessionId },
        select: { revokedAt: true, expiresAt: true },
      });
      if (row === null) return false;
      return row.revokedAt === null && row.expiresAt.getTime() > Date.now();
    },

    async revokeUserSessions(userId) {
      await prisma.session.updateMany({
        where: { userId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
    },

    async rotateRoomCode(roomId, code) {
      try {
        return await prisma.room.update({
          where: { id: roomId },
          data: { code },
          select: {
            id: true,
            name: true,
            code: true,
            defaultLanguage: true,
            ownerId: true,
            createdAt: true,
          },
        });
      } catch (error) {
        if (isUniqueViolation(error)) throw new RoomCodeCollisionError(code);
        throw error;
      }
    },

    async listMembers(roomId) {
      const rows = await prisma.roomMember.findMany({
        where: { roomId },
        select: {
          role: true,
          lastReadSeq: true,
          user: { select: { id: true, displayName: true, language: true } },
        },
        orderBy: [{ joinedAt: 'asc' }],
      });
      return rows.map((row) => ({
        userId: row.user.id,
        displayName: row.user.displayName,
        language: row.user.language,
        role: row.role,
        // BigInt on the wire is a JSON hazard; a real room's seq fits a double.
        lastReadSeq: Number(row.lastReadSeq),
      }));
    },

    async setLastRead(roomId, userId, upToSeq) {
      const target = BigInt(Math.max(0, Math.trunc(upToSeq)));
      // Conditional update: the `lt` guard makes it monotonic in one statement, so two
      // tabs racing can never move the marker backwards.
      const updated = await prisma.roomMember.updateMany({
        where: { roomId, userId, lastReadSeq: { lt: target } },
        data: { lastReadSeq: target },
      });
      if (updated.count > 0) return Number(target);

      const row = await prisma.roomMember.findUnique({
        where: { roomId_userId: { roomId, userId } },
        select: { lastReadSeq: true },
      });
      return row === null ? 0 : Number(row.lastReadSeq);
    },

    async countMembers(roomId) {
      return prisma.roomMember.count({ where: { roomId } });
    },

    async listRoomsForUser(userId): Promise<RoomForUser[]> {
      const rows = await prisma.roomMember.findMany({
        where: { userId },
        select: {
          role: true,
          joinedAt: true,
          lastReadSeq: true,
          room: {
            select: {
              id: true,
              name: true,
              code: true,
              defaultLanguage: true,
              ownerId: true,
              createdAt: true,
            },
          },
        },
        orderBy: [{ joinedAt: 'asc' }],
      });
      return rows.map((row) => ({
        room: row.room,
        role: row.role,
        joinedAt: row.joinedAt,
        lastReadSeq: Number(row.lastReadSeq),
      }));
    },

    async createMessage(input: NewMessage) {
      try {
        const row = await prisma.message.create({
          data: {
            id: input.id,
            roomId: input.roomId,
            authorId: input.authorId,
            clientId: input.clientId,
            seq: BigInt(input.seq),
            text: input.text,
            detectedSourceLang: input.detectedSourceLang,
          },
          select: MESSAGE_SELECT,
        });
        return { record: toMessageRecord(row), created: true };
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
        // Either the idempotency key raced (recoverable) or `seq` collided (not).
        const existing = await prisma.message.findUnique({
          where: { authorId_clientId: { authorId: input.authorId, clientId: input.clientId } },
          select: MESSAGE_SELECT,
        });
        if (existing !== null) return { record: toMessageRecord(existing), created: false };
        logger.error('message.seq_conflict', { roomId: input.roomId, seq: input.seq });
        throw error;
      }
    },

    async updateMessageText(input) {
      const row = await prisma.message.findFirst({
        where: { id: input.messageId, authorId: input.authorId },
        select: MESSAGE_SELECT,
      });
      if (row === null) return null;

      // One transaction: the new text lands only if the stale translations also go.
      const [, updated] = await prisma.$transaction([
        prisma.messageTranslation.deleteMany({ where: { messageId: row.id } }),
        prisma.message.update({
          where: { id: row.id },
          data: { text: input.text, editedAt: input.editedAt },
          select: MESSAGE_SELECT,
        }),
      ]);
      return toMessageRecord(updated);
    },

    async deleteMessage(input) {
      // `deleteMany` with the author in the filter makes the ownership check atomic;
      // `findFirst` first only so the caller learns which `seq` disappeared.
      const row = await prisma.message.findFirst({
        where: { id: input.messageId, authorId: input.authorId },
      });
      if (row === null) return null;
      // `message_translations.message_id` is ON DELETE CASCADE (schema.prisma).
      await prisma.message.delete({ where: { id: row.id } });
      return toMessageRecord(row);
    },

    async findMessageByClientId(authorId, clientId) {
      const row = await prisma.message.findUnique({
        where: { authorId_clientId: { authorId, clientId } },
        select: MESSAGE_SELECT,
      });
      return row === null ? null : toMessageRecord(row);
    },

    findMessageById,

    async listMessages(roomId, query: MessageQuery) {
      if (query.afterSeq !== undefined) {
        const rows = await prisma.message.findMany({
          where: { roomId, seq: { gt: BigInt(query.afterSeq) } },
          orderBy: { seq: 'asc' },
          take: query.limit,
          select: MESSAGE_SELECT,
        });
        return rows.map(toMessageRecord);
      }

      const rows = await prisma.message.findMany({
        where:
          query.beforeSeq === undefined
            ? { roomId }
            : { roomId, seq: { lt: BigInt(query.beforeSeq) } },
        orderBy: { seq: 'desc' },
        take: query.limit,
        select: MESSAGE_SELECT,
      });
      return rows.reverse().map(toMessageRecord);
    },

    async maxSeq(roomId) {
      const result = await prisma.message.aggregate({
        where: { roomId },
        _max: { seq: true },
      });
      return result._max.seq === null ? 0 : Number(result._max.seq);
    },

    async saveTranslation(input) {
      await prisma.messageTranslation.upsert({
        where: { messageId_targetLang: { messageId: input.messageId, targetLang: input.targetLang } },
        create: {
          messageId: input.messageId,
          targetLang: input.targetLang,
          text: input.text,
          provider: input.provider,
          status: input.status,
        },
        // First write wins: an existing translation is not overwritten.
        update: {},
      });
    },

    async listTranslations(messageIds, targetLang) {
      const result = new Map<string, TranslationRecord>();
      if (messageIds.length === 0) return result;

      const rows = await prisma.messageTranslation.findMany({
        where: { messageId: { in: [...messageIds] }, targetLang },
        select: { messageId: true, targetLang: true, text: true, provider: true, status: true },
      });

      for (const row of rows) {
        result.set(row.messageId, {
          messageId: row.messageId,
          targetLang: row.targetLang,
          text: row.text,
          provider: row.provider,
          status: toTranslationStatus(row.status),
        });
      }
      return result;
    },

    async close() {
      await prisma.$disconnect().catch(() => undefined);
    },
  };
}
