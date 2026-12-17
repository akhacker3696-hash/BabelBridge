/**
 * Background retry for a failed translation (FR-19, docs/04 task 2.10).
 *
 * The original was already delivered with `failed: { [lang]: { code } }` (docs/06 §3.4),
 * so a reader is never left waiting. This queue then asks the provider again a few times
 * and, on success, broadcasts a follow-up `message:translated` for that one language.
 *
 * It is deliberately narrow:
 *   - no message row is created or touched, so a retry can never duplicate a message;
 *   - one pending attempt per `(messageId, targetLang)`, so a burst of failures cannot
 *     turn into a burst of provider calls;
 *   - bounded attempts, because a provider that is down stays down and the reader
 *     already has an honest, usable original.
 *
 * The delays are per target language, matching docs/03 §5.3 ("retries are per target
 * language, so one bad language does not re-bill the others").
 */

import { AppError, type ErrorCode, type TranslationDto } from '@babelbridge/shared';
import type { Logger } from '../logger.js';
import type { TranslationService } from './service.js';

/**
 * 5 s, 20 s, 60 s: long enough for a provider blip or our own timeout to clear, short
 * enough that a reader still sees the fix while the message is on screen.
 */
export const RETRY_DELAYS_MS: readonly number[] = [5_000, 20_000, 60_000];

/**
 * A budget pause, an unsupported language or a malformed request will not fix itself;
 * retrying those would only add noise. Everything the provider chain can recover from is
 * retryable.
 */
const RETRYABLE: ReadonlySet<ErrorCode> = new Set<ErrorCode>([
  'TRANSLATION_FAILED',
  'PROVIDER_TIMEOUT',
  'PROVIDER_RATE_LIMITED',
  'PROVIDER_UNAVAILABLE',
]);

export type TranslationRetryTarget = {
  readonly messageId: string;
  readonly roomId: string;
  readonly text: string;
  readonly sourceLang: string;
  readonly targetLang: string;
  /** The author pays, exactly as in the first pass (FR-28). */
  readonly authorId: string;
  readonly authorIsGuest: boolean;
};

export type DeliveredRetry = {
  readonly messageId: string;
  readonly roomId: string;
  readonly targetLang: string;
  readonly translation: TranslationDto;
};

export type TranslationRetryQueue = {
  /** Schedule a retry for one failed language. A no-op for a non-retryable code. */
  enqueueFailure(input: TranslationRetryTarget & { readonly code: ErrorCode }): void;
  /** Attempts waiting on a timer; a diagnostic surface, not a delivery promise. */
  pending(): number;
  /** Cancel every timer. Safe to call twice; used on shutdown. */
  close(): void;
};

type Scheduled = {
  readonly target: TranslationRetryTarget;
  readonly timer: ReturnType<typeof setTimeout>;
};

export function createTranslationRetryQueue(deps: {
  translation: Pick<TranslationService, 'translateOne'>;
  logger: Logger;
  /** Called once per recovered language, for the room broadcast. */
  deliver: (event: DeliveredRetry) => void;
  /** Overridable for tests; production uses `RETRY_DELAYS_MS`. */
  delaysMs?: readonly number[];
}): TranslationRetryQueue {
  const delays = deps.delaysMs ?? RETRY_DELAYS_MS;
  const scheduled = new Map<string, Scheduled>();
  let closed = false;

  const keyOf = (target: { messageId: string; targetLang: string }): string =>
    `${target.messageId}:${target.targetLang}`;

  const attempt = async (
    key: string,
    target: TranslationRetryTarget,
    made: number,
  ): Promise<void> => {
    try {
      const result = await deps.translation.translateOne(
        {
          messageId: target.messageId,
          text: target.text,
          sourceLang: target.sourceLang,
          targetLang: target.targetLang,
          // The retry must use the same room translator as the first pass (Phase 6.6).
          roomId: target.roomId,
        },
        { userId: target.authorId, isGuest: target.authorIsGuest },
      );

      scheduled.delete(key);

      // Only a real translation is worth broadcasting. `budget_exhausted` and `same`
      // are honest outcomes that a second attempt cannot improve.
      if (result.status !== 'translated' && result.status !== 'cached') {
        deps.logger.info('translation.retry_skipped', {
          messageId: target.messageId,
          targetLang: target.targetLang,
          status: result.status,
        });
        return;
      }

      deps.logger.info('translation.retry_succeeded', {
        messageId: target.messageId,
        targetLang: target.targetLang,
        attempts: made + 1,
        status: result.status,
      });
      deps.deliver({
        messageId: target.messageId,
        roomId: target.roomId,
        targetLang: target.targetLang,
        translation: result,
      });
    } catch (error) {
      const code: ErrorCode = error instanceof AppError ? error.code : 'TRANSLATION_FAILED';
      const nextDelay = delays[made + 1];

      if (closed || nextDelay === undefined) {
        scheduled.delete(key);
        deps.logger.warn('translation.retry_exhausted', {
          messageId: target.messageId,
          targetLang: target.targetLang,
          attempts: made + 1,
          code,
        });
        return;
      }

      const timer = setTimeout(() => {
        void attempt(key, target, made + 1);
      }, nextDelay);
      timer.unref?.();
      scheduled.set(key, { target, timer });
      deps.logger.info('translation.retry_scheduled', {
        messageId: target.messageId,
        targetLang: target.targetLang,
        attempt: made + 2,
        delayMs: nextDelay,
        code,
      });
    }
  };

  return {
    enqueueFailure(input) {
      if (closed || !RETRYABLE.has(input.code)) return;

      const key = keyOf(input);
      // One wait per language: a second failure for the same pair adds no information.
      if (scheduled.has(key)) return;

      const firstDelay = delays[0];
      if (firstDelay === undefined) return;

      const target: TranslationRetryTarget = {
        messageId: input.messageId,
        roomId: input.roomId,
        text: input.text,
        sourceLang: input.sourceLang,
        targetLang: input.targetLang,
        authorId: input.authorId,
        authorIsGuest: input.authorIsGuest,
      };
      // Timers must not keep the process alive on their own.
      const timer = setTimeout(() => {
        void attempt(key, target, 0);
      }, firstDelay);
      timer.unref?.();
      scheduled.set(key, { target, timer });

      deps.logger.info('translation.retry_queued', {
        messageId: input.messageId,
        targetLang: input.targetLang,
        code: input.code,
        delayMs: firstDelay,
      });
    },

    pending: () => scheduled.size,

    close() {
      closed = true;
      for (const item of scheduled.values()) clearTimeout(item.timer);
      scheduled.clear();
    },
  };
}
