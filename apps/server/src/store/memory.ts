/**
 * Ephemeral in-process Store.
 *
 * Selected only by `STORE=memory`, which config refuses outside local development.
 * It exists so the walking skeleton can run and be tested on a machine without Docker;
 * it is **not** durable and `/healthz` says so. Postgres is the production truth (ADR-007).
 */

import { randomUUID } from 'node:crypto';
import type { MemberRole, ReportReason } from '@babelbridge/shared';
import {
  HandleTakenError,
  RoomCodeCollisionError,
  type IdempotencyPort,
  type MemberRecord,
  type MessageEditRecord,
  type MessageQuery,
  type MessageRecord,
  type NewMessage,
  type ReportRecord,
  type RoomForUser,
  type RoomRecord,
  type SequencePort,
  type Store,
  type TranslationRecord,
  type TranslationReportRecord,
  type UserRecord,
} from './ports.js';

type MemoryClock = () => number;

function clone<T>(value: T): T {
  return structuredClone(value);
}

export function createMemoryStore(clock: MemoryClock = Date.now): Store {
  const users = new Map<string, UserRecord>();
  const rooms = new Map<string, RoomRecord>();
  const roomsByCode = new Map<string, string>();
  const members = new Map<string, { role: MemberRole; joinedAt: Date; mutedAt: Date | null }>();
  /** Highest `seq` each member has seen; absent means 0 (Phase 6.7). */
  const reads = new Map<string, number>();
  /** The room's own terms, alphabetical (Phase 6.2). */
  const glossary = new Map<string, string[]>();
  /** One flag per `messageId:reporterId` (Phase 6.5). */
  const reports = new Map<
    string,
    { messageId: string; reporterId: string; reason: ReportReason; createdAt: Date }
  >();
  /** One flag per `messageId:targetLang:reporterId` (Phase 6.6). */
  const translationReports = new Map<
    string,
    { messageId: string; targetLang: string; reporterId: string; createdAt: Date }
  >();
  /** Login handle → user id, and per-user credentials (ADR-018). */
  const usersByHandle = new Map<string, string>();
  const passphrases = new Map<string, string>();
  const recoveryCodes = new Map<string, string>();
  const sessions = new Map<
    string,
    { userId: string; createdAt: Date; expiresAt: Date; revokedAt: Date | null }
  >();
  const messages = new Map<string, MessageRecord>();
  /** Replaced text per message, oldest first (Phase 6.4 gap). */
  const messageEdits = new Map<string, MessageEditRecord[]>();
  const messagesByClient = new Map<string, string>();
  const translations = new Map<string, TranslationRecord>();
  const translationKey = (messageId: string, targetLang: string): string =>
    `${messageId}:${targetLang}`;
  /** Set by the retention job; a room row keeps its creation data otherwise (6.9). */
  const archivedAtByRoom = new Map<string, Date>();
  /** Cheap message count per room, maintained by create/delete in this ephemeral store. */
  const roomMessageCount = new Map<string, number>();

  const memberKey = (roomId: string, userId: string): string => `${roomId}:${userId}`;

  return {
    kind: 'memory',

    async createUser(input) {
      const createdAt = new Date(clock());
      const user: UserRecord = {
        id: randomUUID(),
        displayName: input.displayName,
        language: input.language,
        isGuest: true,
        createdAt,
        lastSeenAt: createdAt,
      };
      users.set(user.id, user);
      return clone(user);
    },

    async getUser(id) {
      const user = users.get(id);
      return user === undefined ? null : clone(user);
    },

    async updateUser(id, patch) {
      const user = users.get(id);
      if (user === undefined) return null;
      const updated: UserRecord = {
        ...user,
        ...(patch.displayName === undefined ? {} : { displayName: patch.displayName }),
        ...(patch.language === undefined ? {} : { language: patch.language }),
      };
      users.set(id, updated);
      return clone(updated);
    },

    async createRoomWithOwner(input) {
      if (roomsByCode.has(input.code)) throw new RoomCodeCollisionError(input.code);
      const room: RoomRecord = {
        id: randomUUID(),
        name: input.name,
        code: input.code,
        defaultLanguage: input.defaultLanguage,
        ownerId: input.ownerId,
        createdAt: new Date(clock()),
        provider: 'default',
      };
      rooms.set(room.id, room);
      roomsByCode.set(room.code, room.id);
      members.set(memberKey(room.id, input.ownerId), {
        role: 'owner',
        joinedAt: room.createdAt,
        mutedAt: null,
      });
      return clone(room);
    },

    async findRoomByCode(code) {
      const id = roomsByCode.get(code);
      if (id === undefined) return null;
      const room = rooms.get(id);
      return room === undefined ? null : clone(room);
    },

    async findRoomById(id) {
      const room = rooms.get(id);
      return room === undefined ? null : clone(room);
    },

    async addMember(roomId, userId, role) {
      const key = memberKey(roomId, userId);
      // Idempotent join: a rejoin must never lift a mute the owner set.
      if (members.has(key)) return;
      members.set(key, { role, joinedAt: new Date(clock()), mutedAt: null });
    },

    async isMuted(roomId, userId) {
      return members.get(memberKey(roomId, userId))?.mutedAt != null;
    },

    async setMuted(roomId, userId, muted) {
      const key = memberKey(roomId, userId);
      const membership = members.get(key);
      if (membership === undefined) return null;
      members.set(key, { ...membership, mutedAt: muted ? new Date(clock()) : null });
      return muted;
    },

    async saveReport(input) {
      const key = `${input.messageId}:${input.reporterId}`;
      // The first reason wins; flagging again is not a second signal.
      if (reports.has(key)) return;
      reports.set(key, { ...input, createdAt: new Date(clock()) });
    },

    async listReports(roomId) {
      const result: ReportRecord[] = [];
      for (const report of reports.values()) {
        const message = messages.get(report.messageId);
        if (message === undefined || message.roomId !== roomId) continue;
        const reporter = users.get(report.reporterId);
        if (reporter === undefined) continue;
        result.push({
          messageId: report.messageId,
          messageText: message.text,
          reporterId: report.reporterId,
          reporterName: reporter.displayName,
          reason: report.reason,
          createdAt: report.createdAt,
        });
      }
      return result.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    },

    async findMembership(roomId, userId) {
      return members.get(memberKey(roomId, userId))?.role ?? null;
    },

    async removeMember(roomId, userId) {
      members.delete(memberKey(roomId, userId));
      reads.delete(memberKey(roomId, userId));
    },

    async setLastRead(roomId, userId, upToSeq) {
      const key = memberKey(roomId, userId);
      if (!members.has(key)) return 0;
      const current = reads.get(key) ?? 0;
      const next = Math.max(current, upToSeq);
      if (next !== current) reads.set(key, next);
      return next;
    },

    async findAuthUser(handle) {
      const id = usersByHandle.get(handle);
      if (id === undefined) return null;
      const user = users.get(id);
      const passphraseHash = passphrases.get(id);
      if (user === undefined || passphraseHash === undefined) return null;
      return {
        user: clone(user),
        passphraseHash,
        recoveryCodeHash: recoveryCodes.get(id) ?? null,
      };
    },

    async setAccount(userId, input) {
      const owner = usersByHandle.get(input.handle);
      if (owner !== undefined && owner !== userId) throw new HandleTakenError();
      usersByHandle.set(input.handle, userId);
      passphrases.set(userId, input.passphraseHash);
      recoveryCodes.set(userId, input.recoveryCodeHash);
      const user = users.get(userId);
      if (user !== undefined) users.set(userId, { ...user, isGuest: false });
    },

    async updateCredentials(userId, input) {
      passphrases.set(userId, input.passphraseHash);
      recoveryCodes.set(userId, input.recoveryCodeHash);
    },

    async createSession(userId, expiresAt) {
      const id = randomUUID();
      sessions.set(id, { userId, createdAt: new Date(clock()), expiresAt, revokedAt: null });
      return id;
    },

    async isSessionActive(sessionId) {
      const session = sessions.get(sessionId);
      if (session === undefined) return false;
      if (session.revokedAt !== null) return false;
      return session.expiresAt.getTime() > clock();
    },

    async revokeUserSessions(userId) {
      const now = new Date(clock());
      for (const [id, session] of sessions) {
        if (session.userId === userId && session.revokedAt === null) {
          sessions.set(id, { ...session, revokedAt: now });
        }
      }
    },

    async listSessions(userId) {
      return [...sessions]
        .filter(
          ([, session]) =>
            session.userId === userId &&
            session.revokedAt === null &&
            session.expiresAt.getTime() > clock(),
        )
        .sort(([, a], [, b]) => b.createdAt.getTime() - a.createdAt.getTime())
        .map(([id, session]) => ({
          id,
          createdAt: session.createdAt,
          expiresAt: session.expiresAt,
        }));
    },

    /** Owner-scoped: a session id that belongs to someone else is a miss, not a hit. */
    async revokeSession(userId, sessionId) {
      const session = sessions.get(sessionId);
      if (
        session === undefined ||
        session.userId !== userId ||
        session.revokedAt !== null ||
        session.expiresAt.getTime() <= clock()
      ) {
        return false;
      }
      sessions.set(sessionId, { ...session, revokedAt: new Date(clock()) });
      return true;
    },

    async rotateRoomCode(roomId, code) {
      const room = rooms.get(roomId);
      if (room === undefined) throw new Error(`room ${roomId} does not exist`);
      if (roomsByCode.has(code)) throw new RoomCodeCollisionError(code);
      roomsByCode.delete(room.code);
      roomsByCode.set(code, roomId);
      const updated: RoomRecord = { ...room, code };
      rooms.set(roomId, updated);
      return clone(updated);
    },

    async setRoomProvider(roomId, provider) {
      const room = rooms.get(roomId);
      if (room === undefined) return null;
      const updated: RoomRecord = { ...room, provider };
      rooms.set(roomId, updated);
      return clone(updated);
    },

    async saveTranslationReport(input) {
      const key = `${input.messageId}:${input.targetLang}:${input.reporterId}`;
      // The first flag stands; flagging again is not a second signal.
      if (translationReports.has(key)) return;
      translationReports.set(key, { ...input, createdAt: new Date(clock()) });
    },

    async listTranslationReports(roomId) {
      const result: TranslationReportRecord[] = [];
      for (const report of translationReports.values()) {
        const message = messages.get(report.messageId);
        if (message === undefined || message.roomId !== roomId) continue;
        const translation = translations.get(
          translationKey(report.messageId, report.targetLang),
        );
        // A translation that is gone (an edit, a delete) cannot be judged any more.
        if (translation === undefined) continue;
        const reporter = users.get(report.reporterId);
        if (reporter === undefined) continue;
        result.push({
          messageId: report.messageId,
          messageText: message.text,
          targetLang: report.targetLang,
          translatedText: translation.text,
          reporterId: report.reporterId,
          reporterName: reporter.displayName,
          createdAt: report.createdAt,
        });
      }
      return result.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    },

    async listGlossaryTerms(roomId) {
      return [...(glossary.get(roomId) ?? [])].sort((a, b) => a.localeCompare(b));
    },

    async replaceGlossaryTerms(roomId, terms) {
      // Sorted once here, so both adapters answer in the same order.
      const stored = [...terms].sort((a, b) => a.localeCompare(b));
      glossary.set(roomId, stored);
      return stored;
    },

    async listMembers(roomId) {
      const result: MemberRecord[] = [];
      const prefix = `${roomId}:`;
      for (const [key, membership] of members) {
        if (!key.startsWith(prefix)) continue;
        const user = users.get(key.slice(prefix.length));
        if (user === undefined) continue;
        result.push({
          userId: user.id,
          displayName: user.displayName,
          language: user.language,
          role: membership.role,
          lastReadSeq: reads.get(key) ?? 0,
          muted: membership.mutedAt !== null,
        });
      }
      return result.sort((a, b) => a.displayName.localeCompare(b.displayName));
    },

    async countMembers(roomId) {
      const prefix = `${roomId}:`;
      let count = 0;
      for (const key of members.keys()) {
        if (key.startsWith(prefix)) count += 1;
      }
      return count;
    },

    async listRoomsForUser(userId): Promise<RoomForUser[]> {
      const result: RoomForUser[] = [];
      const suffix = `:${userId}`;
      for (const [key, membership] of members) {
        if (!key.endsWith(suffix)) continue;
        const room = rooms.get(key.slice(0, -suffix.length));
        if (room === undefined) continue;
        result.push({
          room: clone(room),
          role: membership.role,
          joinedAt: membership.joinedAt,
          lastReadSeq: reads.get(key) ?? 0,
        });
      }
      return result.sort((a, b) => a.joinedAt.getTime() - b.joinedAt.getTime());
    },

    async createMessage(input: NewMessage) {
      const clientKey = `${input.authorId}:${input.clientId}`;
      const existingId = messagesByClient.get(clientKey);
      if (existingId !== undefined) {
        const existing = messages.get(existingId);
        if (existing !== undefined) return { record: clone(existing), created: false };
      }
      for (const message of messages.values()) {
        if (message.roomId === input.roomId && message.seq === input.seq) {
          throw new Error(`seq ${input.seq} already exists in room ${input.roomId}`);
        }
      }
      const record: MessageRecord = { ...input, editedAt: null, createdAt: new Date(clock()) };
      messages.set(record.id, record);
      messagesByClient.set(clientKey, record.id);
      roomMessageCount.set(record.roomId, (roomMessageCount.get(record.roomId) ?? 0) + 1);
      return { record: clone(record), created: true };
    },

    async updateMessageText(input) {
      const message = messages.get(input.messageId);
      if (message === undefined || message.authorId !== input.authorId) return null;
      // Flags describe text that is about to be replaced, so they go with it.
      for (const key of translationReports.keys()) {
        if (key.startsWith(`${message.id}:`)) translationReports.delete(key);
      }
      const updated: MessageRecord = {
        ...message,
        text: input.text,
        editedAt: input.editedAt,
      };
      messages.set(updated.id, updated);
      // The text being replaced becomes history, not a lost value.
      const history = messageEdits.get(updated.id) ?? [];
      history.push({ text: message.text, editedAt: input.editedAt });
      messageEdits.set(updated.id, history);
      // The old translations describe text that no longer exists.
      for (const key of translations.keys()) {
        if (key.startsWith(`${updated.id}:`)) translations.delete(key);
      }
      return clone(updated);
    },

    async deleteMessage(input) {
      const message = messages.get(input.messageId);
      if (message === undefined || message.authorId !== input.authorId) return null;
      messages.delete(message.id);
      messagesByClient.delete(`${message.authorId}:${message.clientId}`);
      roomMessageCount.set(
        message.roomId,
        Math.max(0, (roomMessageCount.get(message.roomId) ?? 1) - 1),
      );
      // Postgres cascades these; the memory store must do the same by hand.
      messageEdits.delete(message.id);
      for (const key of reports.keys()) {
        if (key.startsWith(`${message.id}:`)) reports.delete(key);
      }
      for (const key of translationReports.keys()) {
        if (key.startsWith(`${message.id}:`)) translationReports.delete(key);
      }
      for (const key of translations.keys()) {
        if (key.startsWith(`${message.id}:`)) translations.delete(key);
      }
      return clone(message);
    },

    async listMessageEdits(messageId) {
      return clone(messageEdits.get(messageId) ?? []);
    },

    async findMessageByClientId(authorId, clientId) {
      const id = messagesByClient.get(`${authorId}:${clientId}`);
      if (id === undefined) return null;
      const message = messages.get(id);
      return message === undefined ? null : clone(message);
    },

    async findMessageById(id) {
      const message = messages.get(id);
      return message === undefined ? null : clone(message);
    },

    async listMessages(roomId, query: MessageQuery) {
      const inRoom = [...messages.values()]
        .filter((message) => message.roomId === roomId)
        .sort((a, b) => a.seq - b.seq);

      if (query.afterSeq !== undefined) {
        return clone(inRoom.filter((message) => message.seq > query.afterSeq!).slice(0, query.limit));
      }
      const before = query.beforeSeq;
      const candidates = before === undefined ? inRoom : inRoom.filter((message) => message.seq < before);
      return clone(candidates.slice(-query.limit));
    },

    async maxSeq(roomId) {
      let max = 0;
      for (const message of messages.values()) {
        if (message.roomId === roomId && message.seq > max) max = message.seq;
      }
      return max;
    },

    async deleteMessagesBefore(cutoff, limit) {
      // Oldest first, so the loop makes steady progress and the cap is the batch size.
      const expired = [...messages.values()]
        .filter((message) => message.createdAt.getTime() < cutoff.getTime())
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
        .slice(0, Math.max(0, limit))
        .map((message) => message.id);

      for (const id of expired) {
        // Same cascade the database gives us: translations, edits, flags, reports.
        const roomId = messages.get(id)?.roomId;
        if (roomId !== undefined) {
          roomMessageCount.set(roomId, Math.max(0, (roomMessageCount.get(roomId) ?? 1) - 1));
        }
        messages.delete(id);
        messageEdits.delete(id);
        for (const key of reports.keys()) {
          if (key.startsWith(`${id}:`)) reports.delete(key);
        }
        for (const key of translationReports.keys()) {
          if (key.startsWith(`${id}:`)) translationReports.delete(key);
        }
        for (const key of translations.keys()) {
          if (key.startsWith(`${id}:`)) translations.delete(key);
        }
        for (const [clientKey, messageId] of messagesByClient) {
          if (messageId === id) messagesByClient.delete(clientKey);
        }
      }
      return expired.length;
    },

    async archiveRoomsWithoutMessages(olderThan, archivedAt) {
      let changed = 0;
      for (const [id, room] of rooms) {
        if (room.createdAt.getTime() >= olderThan.getTime()) continue;
        if ((archivedAtByRoom.get(id) ?? null) !== null) continue;
        if ((roomMessageCount.get(id) ?? 0) > 0) continue;
        archivedAtByRoom.set(id, archivedAt);
        changed += 1;
      }
      return changed;
    },

    async deleteArchivedRoomsBefore(cutoff) {
      let removed = 0;
      for (const [id, archivedAt] of archivedAtByRoom) {
        if (archivedAt.getTime() >= cutoff.getTime()) continue;
        rooms.delete(id);
        for (const [roomCode, roomId] of roomsByCode) {
          if (roomId === id) roomsByCode.delete(roomCode);
        }
        for (const key of [...members.keys()]) {
          if (key.startsWith(`${id}:`)) {
            members.delete(key);
            reads.delete(key);
          }
        }
        for (const messageId of [...messages.values()]
          .filter((message) => message.roomId === id)
          .map((message) => message.id)) {
          messages.delete(messageId);
          messageEdits.delete(messageId);
          for (const key of translations.keys()) {
            if (key.startsWith(`${messageId}:`)) translations.delete(key);
          }
        }
        glossary.delete(id);
        archivedAtByRoom.delete(id);
        removed += 1;
      }
      return removed;
    },

    async deleteGuestsBefore(cutoff) {
      const authors = new Set([...messages.values()].map((message) => message.authorId));
      let removed = 0;
      for (const [id, user] of users) {
        if (!user.isGuest) continue;
        if (user.lastSeenAt.getTime() >= cutoff.getTime()) continue;
        if (authors.has(id)) continue;
        users.delete(id);
        for (const key of [...members.keys()]) {
          if (key.endsWith(`:${id}`)) {
            members.delete(key);
            reads.delete(key);
          }
        }
        for (const [sessionId, session] of sessions) {
          if (session.userId === id) sessions.delete(sessionId);
        }
        for (const [handle, userId] of usersByHandle) {
          if (userId === id) usersByHandle.delete(handle);
        }
        passphrases.delete(id);
        recoveryCodes.delete(id);
        removed += 1;
      }
      return removed;
    },

    async saveTranslation(input) {
      const key = translationKey(input.messageId, input.targetLang);
      if (translations.has(key)) return;
      translations.set(key, input);
    },

    async listTranslations(messageIds, targetLang) {
      const result = new Map<string, TranslationRecord>();
      for (const messageId of messageIds) {
        const row = translations.get(translationKey(messageId, targetLang));
        if (row !== undefined) result.set(messageId, row);
      }
      return result;
    },

    async close() {
      // Nothing to release.
    },
  };
}

export function createMemorySequence(): SequencePort {
  const counters = new Map<string, number>();
  return {
    async next(roomId, seed) {
      const current = counters.get(roomId);
      const base = current ?? (await seed());
      const next = base + 1;
      counters.set(roomId, next);
      return next;
    },
  };
}

export function createMemoryIdempotency(clock: MemoryClock = Date.now): IdempotencyPort {
  const TTL_MS = 24 * 60 * 60 * 1000;
  const entries = new Map<string, { messageId: string; expiresAt: number }>();
  const keyOf = (userId: string, clientId: string): string => `${userId}:${clientId}`;

  return {
    async find(userId, clientId) {
      const entry = entries.get(keyOf(userId, clientId));
      if (entry === undefined) return null;
      if (entry.expiresAt <= clock()) {
        entries.delete(keyOf(userId, clientId));
        return null;
      }
      return entry.messageId;
    },
    async remember(userId, clientId, messageId) {
      entries.set(keyOf(userId, clientId), { messageId, expiresAt: clock() + TTL_MS });
    },
  };
}
