/**
 * "This is wrong" on a translation (FR-27, Phase 6.6).
 *
 * A reader is the only person who can judge their own translation. One click records the
 * message, the language they read and who flagged it, so the owner can see a pattern (one
 * name mistranslated in twenty messages) and add it to the glossary.
 *
 * The stored translation is never rewritten here: a flag is a signal, not a correction.
 * Any member may flag, including the author, and a repeat flag is the same row.
 */

import {
  AppError,
  type RoomTranslationReportsDto,
  type TranslationReportDto,
} from '@babelbridge/shared';
import type { Store } from '../store/ports.js';

export type TranslationFeedbackService = {
  /** Member-only: flags one stored translation of one message. */
  report(userId: string, roomId: string, messageId: string, targetLang: string): Promise<void>;
  /** Owner-only: every flag in this room, newest first. */
  list(userId: string, roomId: string): Promise<RoomTranslationReportsDto>;
};

export function createTranslationFeedbackService(deps: {
  store: Store;
}): TranslationFeedbackService {
  const { store } = deps;

  const requireMember = async (userId: string, roomId: string): Promise<void> => {
    if ((await store.findMembership(roomId, userId)) === null) {
      throw new AppError('ROOM_NOT_MEMBER');
    }
  };

  return {
    async report(userId, roomId, messageId, targetLang) {
      await requireMember(userId, roomId);

      const message = await store.findMessageById(messageId);
      // Another room's message answers "not found": its existence is not ours to reveal.
      if (message === null || message.roomId !== roomId) {
        throw new AppError('MESSAGE_NOT_FOUND');
      }

      // Only a translation that exists can be judged. The reader may have the original
      // on screen, or an older tab may point at a language that was never translated.
      const stored = await store.listTranslations([messageId], targetLang);
      if (stored.size === 0) {
        throw new AppError(
          'VALIDATION_ERROR',
          'There is no translation in that language yet.',
        );
      }

      await store.saveTranslationReport({ messageId, targetLang, reporterId: userId });
    },

    async list(userId, roomId) {
      const room = await store.findRoomById(roomId);
      if (room === null) throw new AppError('ROOM_NOT_FOUND');
      // A member who is not the owner gets the same answer as a stranger: no list exists
      // for them.
      if (room.ownerId !== userId) throw new AppError('FORBIDDEN');

      const reports: TranslationReportDto[] = (await store.listTranslationReports(roomId)).map(
        (report) => ({
          messageId: report.messageId,
          messageText: report.messageText,
          targetLang: report.targetLang,
          translatedText: report.translatedText,
          reporterId: report.reporterId,
          reporterName: report.reporterName,
          createdAt: report.createdAt.toISOString(),
        }),
      );
      return { reports };
    },
  };
}
