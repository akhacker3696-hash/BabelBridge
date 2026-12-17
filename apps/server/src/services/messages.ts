/**
 * Sending and reading messages (FR-09, FR-12, FR-14, FR-15).
 *
 * The send order is fixed and must not be reordered (docs/07 §3.1):
 *   validate (transport) → membership → idempotency → seq → persist → ack → broadcast
 * Translation is P2's job and is deliberately absent here; the ack never waits on it.
 */

import { randomUUID } from 'node:crypto';
import {
  AppError,
  type DeleteMessageInput,
  type DeleteMessageResultDto,
  type EditMessageInput,
  type EditMessageResultDto,
  type MemberRole,
  type MessageDto,
  type MessageEditsDto,
  type MessagePageDto,
  type SendMessageInput,
  type SendMessageResultDto,
  type SessionUser,
} from '@babelbridge/shared';
import type { Logger } from '../logger.js';
import type {
  IdempotencyPort,
  MessageRecord,
  SequencePort,
  Store,
} from '../store/ports.js';
import { toMessageDto } from './mappers.js';

/** Cold-start history sent with `room:join` (docs/06 §3.3). */
export const INITIAL_HISTORY = 50;
/** Hard cap for one backfill response. */
export const BACKFILL_LIMIT = 200;
/** REST page cap (docs/06 §2.7). */
export const HISTORY_PAGE_LIMIT = 100;

export type SendOutcome = SendMessageResultDto & {
  /** The persisted message, for the broadcast. Not the ack shape itself. */
  readonly message: MessageDto;
};

export type MessageService = {
  send(user: SessionUser, input: SendMessageInput): Promise<SendOutcome>;
  history(
    userId: string,
    roomId: string,
    options: { beforeSeq?: number; limit: number; readerLanguage: string },
  ): Promise<MessagePageDto>;
  backfill(
    userId: string,
    roomId: string,
    sinceSeq: number | null,
    readerLanguage: string,
  ): Promise<{ messages: MessageDto[]; lastSeq: number }>;
  /**
   * Author-only delete (Phase 6.4). The row goes, its translations go, and the `seq` gap
   * stays: ordering for every other message is untouched.
   */
  deleteMessage(user: SessionUser, input: DeleteMessageInput): Promise<DeleteMessageResultDto>;
  /**
   * Author-only edit (Phase 6.4). Replaces the original text, drops the translations that
   * described the old text, and returns the row the broadcast and re-fan-out need.
   */
  editMessage(user: SessionUser, input: EditMessageInput): Promise<EditMessageResultDto>;
  /**
   * Every replaced version of one message, oldest first (FR-43). Any member of the room
   * may read it: the point is that nobody has to trust the author.
   */
  listEdits(userId: string, roomId: string, messageId: string): Promise<MessageEditsDto>;
  requireMember(userId: string, roomId: string): Promise<MemberRole>;
  /**
   * The stored original, for an on-demand translation. Membership is checked against the
   * message's own room, so the caller cannot point at another room's message (3.9).
   */
  getOriginal(userId: string, messageId: string): Promise<MessageRecord>;
};

export function createMessageService(deps: {
  store: Store;
  sequence: SequencePort;
  idempotency: IdempotencyPort;
  logger: Logger;
}): MessageService {
  const { store, sequence, idempotency, logger } = deps;

  const requireMember = async (userId: string, roomId: string): Promise<MemberRole> => {
    const role = await store.findMembership(roomId, userId);
    if (role === null) throw new AppError('ROOM_NOT_MEMBER');
    return role;
  };

  /**
   * A duplicate `clientId` reused in a different room would otherwise echo that room's
   * message content back to the caller. The unique index is `(authorId, clientId)`, so
   * the second room can never insert: reject instead of leaking.
   */
  const duplicateOf = (record: MessageRecord, roomId: string, userId: string): SendOutcome => {
    if (record.roomId !== roomId) {
      logger.warn('message.client_id_reused', { userId, roomId });
      throw new AppError('VALIDATION_ERROR', 'That message id was already used in another room.');
    }
    return {
      message: toMessageDto(record),
      duplicate: true,
      messageId: record.id,
      seq: record.seq,
      serverAt: record.createdAt.toISOString(),
    };
  };

  return {
    requireMember,

    async getOriginal(userId, messageId) {
      const record = await store.findMessageById(messageId);
      if (record === null) throw new AppError('MESSAGE_NOT_FOUND');
      await requireMember(userId, record.roomId);
      return record;
    },

    async deleteMessage(user, input) {
      await requireMember(user.id, input.roomId);

      const record = await store.findMessageById(input.messageId);
      // A message from another room is "not found" here: its existence is not ours to reveal.
      if (record === null || record.roomId !== input.roomId) {
        throw new AppError('MESSAGE_NOT_FOUND');
      }
      if (record.authorId !== user.id) throw new AppError('FORBIDDEN');

      // Author in the query too, so a concurrent delete cannot remove someone else's row.
      const removed = await store.deleteMessage({
        messageId: input.messageId,
        authorId: user.id,
      });
      if (removed === null) throw new AppError('MESSAGE_NOT_FOUND');

      logger.info('message.deleted', {
        userId: user.id,
        roomId: input.roomId,
        seq: removed.seq,
      });
      return { messageId: removed.id, roomId: removed.roomId, seq: removed.seq };
    },

    async editMessage(user, input) {
      await requireMember(user.id, input.roomId);
      // An edit is a new broadcast to everyone, so a mute covers it too (FR-46).
      if (await store.isMuted(input.roomId, user.id)) throw new AppError('MUTED');

      const record = await store.findMessageById(input.messageId);
      if (record === null || record.roomId !== input.roomId) {
        throw new AppError('MESSAGE_NOT_FOUND');
      }
      if (record.authorId !== user.id) throw new AppError('FORBIDDEN');

      const updated = await store.updateMessageText({
        messageId: input.messageId,
        authorId: user.id,
        text: input.text,
        editedAt: new Date(),
      });
      if (updated === null) throw new AppError('MESSAGE_NOT_FOUND');

      logger.info('message.edited', {
        userId: user.id,
        roomId: input.roomId,
        seq: updated.seq,
        textLength: updated.text.length,
      });
      return { message: toMessageDto(updated) };
    },

    async listEdits(userId, roomId, messageId) {
      await requireMember(userId, roomId);

      const record = await store.findMessageById(messageId);
      // The room in the URL must be the message's own room, or the check above proves
      // nothing about this message.
      if (record === null || record.roomId !== roomId) throw new AppError('MESSAGE_NOT_FOUND');

      const edits = await store.listMessageEdits(messageId);
      return {
        edits: edits.map((edit) => ({
          text: edit.text,
          editedAt: edit.editedAt.toISOString(),
        })),
      };
    },

    async send(user, input) {
      const startedAt = Date.now();
      await requireMember(user.id, input.roomId);
      // Before idempotency: a muted member's retry must fail the same way as a new send.
      if (await store.isMuted(input.roomId, user.id)) throw new AppError('MUTED');

      // Fast path. If the key points at a row that no longer exists, fall through
      // instead of trusting the key: the database is the authority.
      const cachedId = await idempotency.find(user.id, input.clientId);
      if (cachedId !== null) {
        const existing = await store.findMessageById(cachedId);
        if (existing !== null) return duplicateOf(existing, input.roomId, user.id);
      }

      const known = await store.findMessageByClientId(user.id, input.clientId);
      if (known !== null) {
        await idempotency.remember(user.id, input.clientId, known.id);
        return duplicateOf(known, input.roomId, user.id);
      }

      const id = randomUUID();
      // seq before insert, deliberately: a failed insert burns a number, which is
      // legal, while a duplicate seq would violate the unique index (docs/07 §3.1).
      const seq = await sequence.next(input.roomId, () => store.maxSeq(input.roomId));
      const { record, created } = await store.createMessage({
        id,
        roomId: input.roomId,
        authorId: user.id,
        clientId: input.clientId,
        seq,
        text: input.text,
        // The sender's language is the source the fan-out translates from. Store it on the
        // message so it stays fixed across edits, even if the profile language changes (6.4).
        detectedSourceLang: user.language,
      });

      if (!created) return duplicateOf(record, input.roomId, user.id);

      await idempotency.remember(user.id, input.clientId, record.id);
      logger.info('message.persisted', {
        userId: user.id,
        roomId: input.roomId,
        seq: record.seq,
        textLength: record.text.length,
        durMs: Date.now() - startedAt,
      });

      return {
        message: toMessageDto(record),
        duplicate: false,
        messageId: record.id,
        seq: record.seq,
        serverAt: record.createdAt.toISOString(),
      };
    },

    async history(userId, roomId, options) {
      await requireMember(userId, roomId);
      const pageSize = Math.min(Math.max(options.limit, 1), HISTORY_PAGE_LIMIT);

      // One extra row answers `hasMore` without a second count query.
      const rows = await store.listMessages(roomId, {
        ...(options.beforeSeq === undefined ? {} : { beforeSeq: options.beforeSeq }),
        limit: pageSize + 1,
      });
      const hasMore = rows.length > pageSize;
      const page = hasMore ? rows.slice(rows.length - pageSize) : rows;
      const oldest = page.at(0);

      const translations = await store.listTranslations(
        page.map((row) => row.id),
        options.readerLanguage,
      );

      return {
        messages: page.map((row) => toMessageDto(row, translations.get(row.id))),
        hasMore,
        nextBeforeSeq: hasMore && oldest !== undefined ? oldest.seq : null,
      };
    },

    async backfill(userId, roomId, sinceSeq, readerLanguage) {
      await requireMember(userId, roomId);

      const rows =
        sinceSeq === null
          ? await store.listMessages(roomId, { limit: INITIAL_HISTORY })
          : await store.listMessages(roomId, { afterSeq: sinceSeq, limit: BACKFILL_LIMIT });

      const translations = await store.listTranslations(
        rows.map((row) => row.id),
        readerLanguage,
      );
      const newest = rows.at(-1);

      return {
        messages: rows.map((row) => toMessageDto(row, translations.get(row.id))),
        lastSeq: newest?.seq ?? (await store.maxSeq(roomId)),
      };
    },
  };
}
