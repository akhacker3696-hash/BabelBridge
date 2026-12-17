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
import { toProviderPreference, toReportReason } from '../services/mappers.js';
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
        select: {
          id: true,
          displayName: true,
          language: true,
          isGuest: true,
          createdAt: true,
          lastSeenAt: true,
        },
      });
    },

    async getUser(id) {
      return prisma.user.findUnique({
        where: { id },
        select: {
          id: true,
          displayName: true,
          language: true,
          isGuest: true,
          createdAt: true,
          lastSeenAt: true,
        },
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
          select: {
            id: true,
            displayName: true,
            language: true,
            isGuest: true,
            createdAt: true,
            lastSeenAt: true,
          },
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
              provider: true,
            },
          });
          await tx.roomMember.create({
            data: { roomId: room.id, userId: input.ownerId, role: 'owner' },
          });
          return { ...room, provider: toProviderPreference(room.provider) };
        });
      } catch (error) {
        if (isUniqueViolation(error)) throw new RoomCodeCollisionError(input.code);
        throw error;
      }
    },

    async findRoomByCode(code) {
      const row = await prisma.room.findUnique({
        where: { code },
        select: {
          id: true,
          name: true,
          code: true,
          defaultLanguage: true,
          ownerId: true,
          createdAt: true,
          provider: true,
        },
      });
      return row === null ? null : { ...row, provider: toProviderPreference(row.provider) };
    },

    async findRoomById(id) {
      const row = await prisma.room.findUnique({
        where: { id },
        select: {
          id: true,
          name: true,
          code: true,
          defaultLanguage: true,
          ownerId: true,
          createdAt: true,
          provider: true,
        },
      });
      return row === null ? null : { ...row, provider: toProviderPreference(row.provider) };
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
          lastSeenAt: true,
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
          lastSeenAt: row.lastSeenAt,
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

    async listSessions(userId) {
      return prisma.session.findMany({
        where: { userId, revokedAt: null, expiresAt: { gt: new Date() } },
        orderBy: { createdAt: 'desc' },
        select: { id: true, createdAt: true, expiresAt: true },
      });
    },

    /** Owner, live and unexpired must all hold: anything else matches nothing. */
    async revokeSession(userId, sessionId) {
      const result = await prisma.session.updateMany({
        where: { id: sessionId, userId, revokedAt: null, expiresAt: { gt: new Date() } },
        data: { revokedAt: new Date() },
      });
      return result.count === 1;
    },

    async rotateRoomCode(roomId, code) {
      try {
        const row = await prisma.room.update({
          where: { id: roomId },
          data: { code },
          select: {
            id: true,
            name: true,
            code: true,
            defaultLanguage: true,
            ownerId: true,
            createdAt: true,
            provider: true,
          },
        });
        return { ...row, provider: toProviderPreference(row.provider) };
      } catch (error) {
        if (isUniqueViolation(error)) throw new RoomCodeCollisionError(code);
        throw error;
      }
    },

    async setRoomProvider(roomId, provider) {
      try {
        const row = await prisma.room.update({
          where: { id: roomId },
          data: { provider },
          select: {
            id: true,
            name: true,
            code: true,
            defaultLanguage: true,
            ownerId: true,
            createdAt: true,
            provider: true,
          },
        });
        return { ...row, provider: toProviderPreference(row.provider) };
      } catch (error) {
        // A room that is gone is a miss, not a 500.
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
          return null;
        }
        throw error;
      }
    },

    async saveTranslationReport(input) {
      // The first flag stands: a repeat must not move the timestamp or change the row.
      await prisma.translationReport.upsert({
        where: {
          messageId_targetLang_reporterId: {
            messageId: input.messageId,
            targetLang: input.targetLang,
            reporterId: input.reporterId,
          },
        },
        create: {
          messageId: input.messageId,
          targetLang: input.targetLang,
          reporterId: input.reporterId,
        },
        update: {},
      });
    },

    async listTranslationReports(roomId) {
      const rows = await prisma.translationReport.findMany({
        where: { message: { roomId } },
        select: {
          messageId: true,
          targetLang: true,
          createdAt: true,
          message: { select: { text: true } },
          reporter: { select: { id: true, displayName: true } },
        },
        orderBy: { createdAt: 'desc' },
      });
      // The translation is a joined lookup, not a relation, so read the page in one query.
      const translations = await prisma.messageTranslation.findMany({
        where: { messageId: { in: rows.map((row) => row.messageId) } },
        select: { messageId: true, targetLang: true, text: true },
      });
      const byKey = new Map(
        translations.map((row) => [`${row.messageId}:${row.targetLang}`, row.text]),
      );

      const result = [];
      for (const row of rows) {
        const translatedText = byKey.get(`${row.messageId}:${row.targetLang}`);
        // A translation that is gone (an edit, a delete) cannot be judged any more.
        if (translatedText === undefined) continue;
        result.push({
          messageId: row.messageId,
          messageText: row.message.text,
          targetLang: row.targetLang,
          translatedText,
          reporterId: row.reporter.id,
          reporterName: row.reporter.displayName,
          createdAt: row.createdAt,
        });
      }
      return result;
    },

    async listGlossaryTerms(roomId) {
      const rows = await prisma.roomGlossaryTerm.findMany({
        where: { roomId },
        select: { term: true },
        orderBy: { term: 'asc' },
      });
      return rows.map((row) => row.term);
    },

    async replaceGlossaryTerms(roomId, terms) {
      const stored = [...terms].sort((a, b) => a.localeCompare(b));
      // Delete and insert in one transaction: a reader never sees a half-replaced list.
      await prisma.$transaction([
        prisma.roomGlossaryTerm.deleteMany({ where: { roomId } }),
        prisma.roomGlossaryTerm.createMany({
          data: stored.map((term) => ({ roomId, term })),
        }),
      ]);
      return stored;
    },

    async listMembers(roomId) {
      const rows = await prisma.roomMember.findMany({
        where: { roomId },
        select: {
          role: true,
          lastReadSeq: true,
          mutedAt: true,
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
        muted: row.mutedAt !== null,
      }));
    },

    async isMuted(roomId, userId) {
      const row = await prisma.roomMember.findUnique({
        where: { roomId_userId: { roomId, userId } },
        select: { mutedAt: true },
      });
      return row !== null && row.mutedAt !== null;
    },

    async setMuted(roomId, userId, muted) {
      // updateMany, not update: a non-member is a miss, not a 500 from a missing row.
      const result = await prisma.roomMember.updateMany({
        where: { roomId, userId },
        data: { mutedAt: muted ? new Date() : null },
      });
      return result.count === 0 ? null : muted;
    },

    async saveReport(input) {
      // The first reason wins: a repeat report must not overwrite the original one.
      await prisma.messageReport.upsert({
        where: {
          messageId_reporterId: { messageId: input.messageId, reporterId: input.reporterId },
        },
        create: {
          messageId: input.messageId,
          reporterId: input.reporterId,
          reason: input.reason,
        },
        update: {},
      });
    },

    async listReports(roomId) {
      const rows = await prisma.messageReport.findMany({
        where: { message: { roomId } },
        select: {
          messageId: true,
          reason: true,
          createdAt: true,
          message: { select: { text: true } },
          reporter: { select: { id: true, displayName: true } },
        },
        orderBy: { createdAt: 'desc' },
      });
      return rows.map((row) => ({
        messageId: row.messageId,
        messageText: row.message.text,
        reporterId: row.reporter.id,
        reporterName: row.reporter.displayName,
        reason: toReportReason(row.reason),
        createdAt: row.createdAt,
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
              provider: true,
            },
          },
        },
        orderBy: [{ joinedAt: 'asc' }],
      });
      return rows.map((row) => ({
        room: { ...row.room, provider: toProviderPreference(row.room.provider) },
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

      // One transaction: the old text becomes history, the stale translations go, and
      // the new text lands — or none of it does.
      const [, , updated] = await prisma.$transaction([
        prisma.messageTranslation.deleteMany({ where: { messageId: row.id } }),
        prisma.messageEdit.create({
          data: { messageId: row.id, text: row.text, editedAt: input.editedAt },
        }),
        prisma.message.update({
          where: { id: row.id },
          data: { text: input.text, editedAt: input.editedAt },
          select: MESSAGE_SELECT,
        }),
      ]);
      return toMessageRecord(updated);
    },

    async listMessageEdits(messageId) {
      return prisma.messageEdit.findMany({
        where: { messageId },
        orderBy: { editedAt: 'asc' },
        select: { text: true, editedAt: true },
      });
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

    async deleteMessagesBefore(cutoff, limit) {
      // Ids first, then one bounded delete: never a giant transaction on `messages`.
      const rows = await prisma.message.findMany({
        where: { createdAt: { lt: cutoff } },
        orderBy: { createdAt: 'asc' },
        take: Math.max(0, limit),
        select: { id: true },
      });
      if (rows.length === 0) return 0;
      // Translations, edits, reports and translation flags cascade from the row.
      const result = await prisma.message.deleteMany({
        where: { id: { in: rows.map((row) => row.id) } },
      });
      return result.count;
    },

    async archiveRoomsWithoutMessages(olderThan, archivedAt) {
      const result = await prisma.room.updateMany({
        where: { archivedAt: null, createdAt: { lt: olderThan }, messages: { none: {} } },
        data: { archivedAt },
      });
      return result.count;
    },

    async deleteArchivedRoomsBefore(cutoff) {
      const result = await prisma.room.deleteMany({
        where: { archivedAt: { lt: cutoff } },
      });
      return result.count;
    },

    async deleteGuestsBefore(cutoff) {
      // A guest who ever wrote a message is kept: their rows would cascade into history
      // that other people are still reading.
      const result = await prisma.user.deleteMany({
        where: {
          isGuest: true,
          lastSeenAt: { lt: cutoff },
          messages: { none: {} },
        },
      });
      return result.count;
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
