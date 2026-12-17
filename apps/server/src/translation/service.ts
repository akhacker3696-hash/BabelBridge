/**
 * Translation pipeline (FR-24…FR-28, docs/03 §5).
 *
 * Order, per target language, exactly as the diagram:
 *   same-language → cache → budget → provider → counters → cache-write → history.
 *
 * A cache hit costs nothing, so it is served even when the budget is spent; the budget
 * only gates calls that would actually be billed (FR-25, docs/03 §5.4).
 *
 * Nothing here is awaited by the send ack: the sender already has `{messageId, seq}` and
 * translations arrive as a follow-up event (RT9, ADR-002).
 *
 * One provider call per *distinct language*, never per member (ADR-004). The fan-out set
 * is bounded by `MAX_FANOUT_LANGS`, which is a cost control, not a style choice.
 */

import {
  AppError,
  isSameLanguage,
  isSupportedLanguage,
  type ErrorCode,
  type TranslationDto,
} from '@babelbridge/shared';
import type { BudgetService, BudgetWarning } from '../budget/service.js';
import type { Logger } from '../logger.js';
import type { ProviderRegistry, TranslationProvider } from '../providers/index.js';
import type { Store } from '../store/ports.js';
import { TimeoutError, withTimeout } from '../util/timeout.js';
import { translationCacheKey } from './cache-key.js';
import type { TranslationCache } from './cache.js';
import { PreservedSegmentLostError, maskPreserved } from './preserve.js';
import { splitForTranslation } from './sentences.js';

/** NFR-02 / docs/03 §5.3. Overridden by `PROVIDER_TIMEOUT_MS` in config. */
export const DEFAULT_TIMEOUT_MS = 2_500;

export type BillingContext = {
  readonly userId: string;
  readonly isGuest: boolean;
};

export type FanoutResult = {
  readonly translations: Record<string, TranslationDto>;
  readonly failed: Record<string, { readonly code: ErrorCode }>;
  /** Present when this pass crossed 80 % of a cap and no warning was sent in the last hour. */
  readonly warning: BudgetWarning | null;
};

export type TranslateOneInput = {
  readonly messageId: string;
  readonly text: string;
  readonly sourceLang: string;
  readonly targetLang: string;
  /** The room's own terms, which the provider must not translate (FR-44). */
  readonly glossary?: readonly string[];
  /**
   * The message's room, when the caller knows it. The room may name its own translator
   * (Phase 6.6), so a request without a room uses the server default.
   */
  readonly roomId?: string;
};

export type TranslationService = {
  /** Fan out one message to the room's distinct reader languages. Never throws. */
  translateForRoom(input: {
    readonly messageId: string;
    readonly text: string;
    readonly sourceLang: string;
    readonly roomId: string;
    /** The author pays: they are the one causing the provider calls. */
    readonly authorId: string;
    readonly authorIsGuest: boolean;
    /**
     * Long messages arrive in sentences (FR-48): this fires once per finished sentence with
     * the text so far, in order, before the final `message:translated`.
     */
    readonly onPartial?: (targetLang: string, text: string) => void;
  }): Promise<FanoutResult>;
  /** One target language; throws an AppError on failure, degrades at the budget cap. */
  translateOne(input: TranslateOneInput, billing?: BillingContext): Promise<TranslationDto>;
};

/**
 * Distinct reader languages, most readers first, source language removed, capped.
 * A tie keeps member order, which is stable and therefore testable.
 *
 * P2 selection is by membership: presence does not exist until P3, and translating for
 * a member who is offline still serves them on their next reload.
 */
export function resolveFanoutTargets(input: {
  readonly readers: readonly { readonly language: string }[];
  readonly sourceLang: string;
  readonly maxLangs: number;
}): string[] {
  const readers = new Map<string, number>();
  for (const reader of input.readers) {
    if (!isSupportedLanguage(reader.language)) continue;
    if (isSameLanguage(reader.language, input.sourceLang)) continue;
    readers.set(reader.language, (readers.get(reader.language) ?? 0) + 1);
  }

  return [...readers.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, Math.max(0, input.maxLangs))
    .map(([language]) => language);
}

export function createTranslationService(deps: {
  provider: TranslationProvider;
  cache: TranslationCache;
  store: Store;
  budget: BudgetService;
  logger: Logger;
  maxFanoutLangs: number;
  timeoutMs?: number;
  /** Every reachable translator; a room's own choice is looked up here (Phase 6.6). */
  providers?: ProviderRegistry;
}): TranslationService {
  const { provider, cache, store, budget, logger } = deps;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  /**
   * The room's choice, falling back to the server default. A datastore failure must not
   * cost the message: translate with the default rather than refuse (same as glossary).
   */
  const providerForRoom = async (roomId: string | undefined): Promise<TranslationProvider> => {
    if (roomId === undefined || deps.providers === undefined) return provider;
    try {
      const room = await store.findRoomById(roomId);
      if (room === null || room.provider === 'default') return provider;
      return deps.providers.byPreference[room.provider] ?? provider;
    } catch (error) {
      logger.warn('translation.room_provider_failed', {
        roomId,
        detail: error instanceof Error ? error.message.slice(0, 120) : 'unknown error',
      });
      return provider;
    }
  };

  const persist = async (
    input: TranslateOneInput,
    text: string,
    providerName: string,
  ): Promise<void> => {
    try {
      await store.saveTranslation({
        messageId: input.messageId,
        targetLang: input.targetLang,
        text,
        provider: providerName,
        status: 'translated',
      });
    } catch (error) {
      // The reader got the translation; history is worse, the message is not lost.
      logger.warn('translation.persist_failed', {
        messageId: input.messageId,
        targetLang: input.targetLang,
        detail: error instanceof Error ? error.message.slice(0, 120) : 'unknown error',
      });
    }
  };

  /**
   * The provider work for one text: same-language, cache, budget, mask, call, counters,
   * cache write. `translateOne` adds persistence; the partial path (FR-48) calls this per
   * sentence and persists only the joined result.
   */
  const translateText = async (
    input: TranslateOneInput,
    billing: BillingContext | undefined,
    activeProvider: TranslationProvider,
  ): Promise<TranslationDto> => {
    // src === tgt costs nothing and is not an error (FR-26).
    if (isSameLanguage(input.sourceLang, input.targetLang)) {
      return { text: input.text, status: 'same' };
    }
    if (!activeProvider.supports(input.targetLang)) {
      throw new AppError('TRANSLATION_FAILED', undefined, { targetLang: 'unsupported' });
    }

    const key = translationCacheKey({
      provider: activeProvider.name,
      sourceLang: input.sourceLang,
      targetLang: input.targetLang,
      text: input.text,
      ...(input.glossary === undefined ? {} : { glossary: input.glossary }),
    });

    // Cache before budget: a hit bills nothing, so a spent budget must not hide it.
    const cached = await cache.get(key);
    if (cached !== null) {
      return { text: cached.text, status: 'cached', provider: cached.provider };
    }

    if (billing !== undefined) {
      const decision = await budget.canSpend({
        userId: billing.userId,
        isGuest: billing.isGuest,
        chars: input.text.length,
      });
      if (!decision.allowed) {
        // Neutral degradation: the original is already delivered, nothing throws (FR-28).
        logger.info('translation.budget_paused', {
          messageId: input.messageId,
          targetLang: input.targetLang,
          scope: decision.scope,
          usedChars: decision.usedChars,
          capChars: decision.capChars,
        });
        return { text: input.text, status: 'budget_exhausted' };
      }
    }

    // Code, URLs, @mentions, numbers and the room's glossary terms are masked before the
    // provider sees them, so a translator cannot rewrite what must stay byte-identical
    // (FR-29, FR-44). The cache key above uses the original text and terms, so a masked
    // and an unmasked path cannot collide.
    const preserved = maskPreserved(input.text, input.glossary ?? []);

    let output;
    try {
      output = await withTimeout(
        activeProvider.translate(
          {
            text: preserved.masked,
            sourceLang: input.sourceLang,
            targetLang: input.targetLang,
          },
          AbortSignal.timeout(timeoutMs),
        ),
        timeoutMs,
      );
    } catch (error) {
      // Normalised at the boundary: nothing above sees a vendor's error shape.
      if (error instanceof AppError) throw error;
      if (error instanceof TimeoutError) throw new AppError('PROVIDER_TIMEOUT');
      throw new AppError('PROVIDER_UNAVAILABLE');
    }

    // A provider that drops or duplicates a token would change the author's code or link,
    // so that translation is refused and the original is delivered instead (FR-19).
    let translatedText: string;
    try {
      translatedText = preserved.restore(output.text);
    } catch (error) {
      if (!(error instanceof PreservedSegmentLostError)) throw error;
      logger.warn('translation.preserve_failed', {
        messageId: input.messageId,
        targetLang: input.targetLang,
        provider: output.provider,
        segmentCount: preserved.tokens.length,
      });
      throw new AppError('TRANSLATION_FAILED', undefined, {
        targetLang: input.targetLang,
        reason: 'preserved segment lost',
      });
    }

    // Counters before caching (docs/03 §5.4): a crash must not under-count. A counter
    // outage costs us accounting accuracy, not the translation we already paid for.
    if (billing !== undefined) {
      try {
        await budget.record({ userId: billing.userId, chars: output.billedChars });
      } catch (error) {
        logger.error('budget.record_failed', {
          messageId: input.messageId,
          targetLang: input.targetLang,
          detail: error instanceof Error ? error.message.slice(0, 120) : 'unknown error',
        });
      }
    }

    await cache.set(key, {
      v: 1,
      text: translatedText,
      detectedSourceLang: output.detectedSourceLang,
      provider: output.provider,
      billedChars: output.billedChars,
    });

    return { text: translatedText, status: 'translated', provider: output.provider };
  };

  /** One target language, stored for history. The caller sees the same shape as before. */
  const translateOne = async (
    input: TranslateOneInput,
    billing?: BillingContext,
  ): Promise<TranslationDto> => {
    const activeProvider = await providerForRoom(input.roomId);
    const result = await translateText(input, billing, activeProvider);
    // `same` and `budget_exhausted` carry the original text: storing them would make the
    // history claim a translation that never happened.
    if (result.status === 'translated' || result.status === 'cached') {
      await persist(input, result.text, result.provider ?? activeProvider.name);
    }
    return result;
  };

  return {
    translateOne,

    async translateForRoom(input) {
      const translations: Record<string, TranslationDto> = {};
      const failed: Record<string, { code: ErrorCode }> = {};
      const billing: BillingContext = {
        userId: input.authorId,
        isGuest: input.authorIsGuest,
      };

      // One read per message, not per language: the terms are the room's, not the target's.
      let glossary: string[] = [];
      try {
        glossary = await store.listGlossaryTerms(input.roomId);
      } catch (error) {
        // A glossary outage must not cost the message: translate without it.
        logger.warn('translation.glossary_failed', {
          roomId: input.roomId,
          detail: error instanceof Error ? error.message.slice(0, 120) : 'unknown error',
        });
      }

      // One resolution per message: every language in this room uses the same translator.
      const roomProvider = await providerForRoom(input.roomId);

      const members = await store.listMembers(input.roomId);
      const targets = resolveFanoutTargets({
        readers: members,
        sourceLang: input.sourceLang,
        maxLangs: deps.maxFanoutLangs,
      });

      // Sentences, not one block: the reader gets the first line while the rest is in
      // flight (FR-48). A short message is one part, so nothing changes for it.
      const parts = splitForTranslation(input.text);

      const translateParts = async (targetLang: string): Promise<TranslationDto> => {
        let joined = '';
        let anyTranslated = false;
        let lastProvider: string | undefined;

        for (const [index, part] of parts.entries()) {
          const result = await translateText(
            {
              messageId: input.messageId,
              text: part,
              sourceLang: input.sourceLang,
              targetLang,
              glossary,
            },
            billing,
            roomProvider,
          );
          joined += result.text;
          if (result.status === 'translated') anyTranslated = true;
          lastProvider = result.provider ?? lastProvider;

          // Not after the last part: the final event carries the whole text anyway.
          if (index < parts.length - 1) {
            logger.info('translation.partial', {
              messageId: input.messageId,
              targetLang,
              part: index + 1,
              parts: parts.length,
              chars: joined.length,
            });
            try {
              input.onPartial?.(targetLang, joined);
            } catch (error) {
              // The reader's tab is not the message: a listener that throws is not fatal.
              logger.warn('translation.partial_emit_failed', {
                messageId: input.messageId,
                targetLang,
                detail: error instanceof Error ? error.message.slice(0, 120) : 'unknown error',
              });
            }
          }
        }

        // The history row is the whole message, never a part.
        await persist(
          { messageId: input.messageId, text: input.text, sourceLang: input.sourceLang, targetLang },
          joined,
          lastProvider ?? roomProvider.name,
        );
        return {
          text: joined,
          status: anyTranslated ? 'translated' : 'cached',
          ...(lastProvider === undefined ? {} : { provider: lastProvider }),
        };
      };

      // Bounded by maxFanoutLangs (≤ 5), so this parallel fan-out cannot grow with input.
      await Promise.all(
        targets.map(async (targetLang) => {
          const startedAt = Date.now();
          try {
            const result =
              parts.length > 1
                ? await translateParts(targetLang)
                : await translateOne(
                    {
                      messageId: input.messageId,
                      text: input.text,
                      sourceLang: input.sourceLang,
                      targetLang,
                      glossary,
                      roomId: input.roomId,
                    },
                    billing,
                  );
            translations[targetLang] = result;
            logger.info('translation.resolved', {
              messageId: input.messageId,
              roomId: input.roomId,
              targetLang,
              status: result.status,
              provider: result.provider ?? null,
              durationMs: Date.now() - startedAt,
              textLength: input.text.length,
            });
          } catch (error) {
            const code: ErrorCode = error instanceof AppError ? error.code : 'TRANSLATION_FAILED';
            failed[targetLang] = { code };
            logger.warn('translation.failed', {
              messageId: input.messageId,
              roomId: input.roomId,
              targetLang,
              code,
              durationMs: Date.now() - startedAt,
            });
          }
        }),
      );

      let warning: BudgetWarning | null = null;
      try {
        warning = await budget.claimWarning({
          userId: input.authorId,
          isGuest: input.authorIsGuest,
        });
      } catch (error) {
        // A missing warning is quieter than a failed message.
        logger.warn('budget.warning_failed', {
          detail: error instanceof Error ? error.message.slice(0, 120) : 'unknown error',
        });
      }

      return { translations, failed, warning };
    },
  };
}
