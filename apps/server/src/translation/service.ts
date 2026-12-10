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
import type { TranslationProvider } from '../providers/index.js';
import type { Store } from '../store/ports.js';
import { TimeoutError, withTimeout } from '../util/timeout.js';
import { translationCacheKey } from './cache-key.js';
import type { TranslationCache } from './cache.js';
import { PreservedSegmentLostError, maskPreserved } from './preserve.js';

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
}): TranslationService {
  const { provider, cache, store, budget, logger } = deps;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;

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

  const translateOne = async (
    input: TranslateOneInput,
    billing?: BillingContext,
  ): Promise<TranslationDto> => {
    // src === tgt costs nothing and is not an error (FR-26).
    if (isSameLanguage(input.sourceLang, input.targetLang)) {
      return { text: input.text, status: 'same' };
    }
    if (!provider.supports(input.targetLang)) {
      throw new AppError('TRANSLATION_FAILED', undefined, { targetLang: 'unsupported' });
    }

    const key = translationCacheKey({
      provider: provider.name,
      sourceLang: input.sourceLang,
      targetLang: input.targetLang,
      text: input.text,
    });

    // Cache before budget: a hit bills nothing, so a spent budget must not hide it.
    const cached = await cache.get(key);
    if (cached !== null) {
      await persist(input, cached.text, cached.provider);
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

    // Code, URLs, @mentions and numbers are masked before the provider sees them, so a
    // translator cannot rewrite what must stay byte-identical (FR-29). The cache key above
    // still uses the original text, so a masked and an unmasked path cannot collide.
    const preserved = maskPreserved(input.text);

    let output;
    try {
      output = await withTimeout(
        provider.translate(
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
    await persist(input, translatedText, output.provider);

    return { text: translatedText, status: 'translated', provider: output.provider };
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

      const members = await store.listMembers(input.roomId);
      const targets = resolveFanoutTargets({
        readers: members,
        sourceLang: input.sourceLang,
        maxLangs: deps.maxFanoutLangs,
      });

      // Bounded by maxFanoutLangs (≤ 5), so this parallel fan-out cannot grow with input.
      await Promise.all(
        targets.map(async (targetLang) => {
          const startedAt = Date.now();
          try {
            const result = await translateOne(
              {
                messageId: input.messageId,
                text: input.text,
                sourceLang: input.sourceLang,
                targetLang,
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
