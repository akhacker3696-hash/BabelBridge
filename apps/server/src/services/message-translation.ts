/**
 * `message:translate` (docs/06 §3.3, FR-20, FR-25).
 *
 * History is served translated only for the caller's current language; switching a single
 * message to another language is this explicit, rate-limited request. The source text is
 * always the stored original and membership is checked in the message's own room, so a
 * caller cannot read another room's message by guessing an id.
 */

import {
  AppError,
  DEFAULT_LANGUAGE,
  type SessionUser,
  type TranslateMessageInput,
  type TranslateMessageResultDto,
} from '@babelbridge/shared';
import type { Store } from '../store/ports.js';
import type { TranslationService } from '../translation/service.js';

export type MessageTranslationService = {
  translate(user: SessionUser, input: TranslateMessageInput): Promise<TranslateMessageResultDto>;
};

export function createMessageTranslationService(deps: {
  store: Store;
  translation: TranslationService;
  messages: { getOriginal(userId: string, messageId: string): Promise<{ roomId: string; text: string; authorId: string; detectedSourceLang: string | null }> };
}): MessageTranslationService {
  const { store, translation, messages } = deps;

  return {
    async translate(user, input) {
      const original = await messages.getOriginal(user.id, input.messageId);

      // The message may not carry a detected language yet; the author's profile is the
      // honest fallback, and it never claims the reader's language (which would short-circuit).
      const author = original.detectedSourceLang === null ? await store.getUser(original.authorId) : null;
      const sourceLang =
        original.detectedSourceLang ?? author?.language ?? DEFAULT_LANGUAGE;

      // The room's terms apply here too, or switching one message to another language
      // would translate what the room decided to keep (FR-44).
      const glossary = await store.listGlossaryTerms(original.roomId);

      try {
        const result = await translation.translateOne(
          {
            messageId: input.messageId,
            text: original.text,
            sourceLang,
            targetLang: input.targetLang,
            glossary,
            // The room may name its own translator (Phase 6.6).
            roomId: original.roomId,
          },
          // The reader who asked pays for this call (FR-28).
          { userId: user.id, isGuest: user.isGuest },
        );

        return {
          messageId: input.messageId,
          targetLang: input.targetLang,
          text: result.text,
          status: result.status,
          ...(result.provider === undefined ? {} : { provider: result.provider }),
        };
      } catch (error) {
        if (error instanceof AppError) throw error;
        throw new AppError('TRANSLATION_FAILED');
      }
    },
  };
}
