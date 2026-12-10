/**
 * Per-provider circuit breaker (docs/03 §5.3, ADR-010, C-16).
 *
 * A provider that is down should cost one timeout, not one timeout per message. After
 * `failureThreshold` consecutive provider failures the breaker opens for `openMs`; while
 * open, calls fail immediately with `PROVIDER_UNAVAILABLE` so the caller degrades at once
 * instead of paying 2.5 s of latency. After the window exactly one probe is allowed
 * (half-open): a success closes the breaker, a failure reopens it.
 *
 * State is per process. Sharing it across nodes belongs with the Redis adapter (P3.1);
 * until then each node learns the outage on its own, which is slower but never wrong.
 *
 * It is a decorator over `TranslationProvider`, so nothing above the provider seam knows
 * a breaker exists and the translation service is unchanged.
 */

import { AppError, type ErrorCode } from '@babelbridge/shared';
import type { Logger } from '../logger.js';
import type { DependencyState, TranslationProvider } from './index.js';

export type BreakerOptions = {
  /** Consecutive failures that open the breaker. */
  readonly failureThreshold: number;
  /** How long the breaker stays open before a probe is allowed. */
  readonly openMs: number;
  readonly logger: Logger;
  /** Injectable clock so a test can cross the open window without sleeping. */
  readonly now?: () => number;
};

type BreakerState = 'closed' | 'open' | 'half-open';

/**
 * A translation that fails because the language is unsupported is our mistake, not the
 * provider's health. Counting it would open the breaker for text it can never translate.
 */
const COUNTED_CODES: ReadonlySet<ErrorCode> = new Set<ErrorCode>([
  'PROVIDER_TIMEOUT',
  'PROVIDER_UNAVAILABLE',
  'PROVIDER_RATE_LIMITED',
]);

function isProviderFailure(error: unknown): boolean {
  if (error instanceof AppError) return COUNTED_CODES.has(error.code);
  // A transport error that escaped the adapter still means "the provider is not well".
  return true;
}

export function createBreakerProvider(
  inner: TranslationProvider,
  options: BreakerOptions,
): TranslationProvider {
  const now = options.now ?? Date.now;
  let state: BreakerState = 'closed';
  let failures = 0;
  let openedAt = 0;
  let probeInFlight = false;

  const open = (): void => {
    state = 'open';
    openedAt = now();
    options.logger.warn('provider.breaker_open', {
      provider: inner.name,
      failures,
      openMs: options.openMs,
    });
  };

  const close = (): void => {
    state = 'closed';
    failures = 0;
    options.logger.info('provider.breaker_closed', { provider: inner.name });
  };

  /** While open the state cannot change without a call, so one probe is enough. */
  const reject = (breaker: 'open' | 'half-open'): never => {
    throw new AppError('PROVIDER_UNAVAILABLE', undefined, {
      provider: inner.name,
      breaker,
    });
  };

  return {
    name: inner.name,

    supports: (languageCode) => inner.supports(languageCode),

    async translate(input, signal) {
      if (state === 'open') {
        if (now() - openedAt < options.openMs) reject('open');
        // The window elapsed: let exactly one call through to learn the truth.
        state = 'half-open';
      }
      if (state === 'half-open') {
        if (probeInFlight) reject('half-open');
        probeInFlight = true;
      }

      try {
        const output = await inner.translate(input, signal);
        probeInFlight = false;
        if (state !== 'closed') close();
        else failures = 0;
        return output;
      } catch (error) {
        probeInFlight = false;
        if (!isProviderFailure(error)) throw error;
        failures += 1;
        // A failed probe reopens at once; otherwise only the threshold opens it.
        if (state === 'half-open' || failures >= options.failureThreshold) open();
        throw error;
      }
    },

    async healthCheck(): Promise<DependencyState> {
      if (state === 'open' && now() - openedAt < options.openMs) {
        // Do not probe a provider we have already given up on; report, do not call.
        return { ok: false, detail: `circuit breaker open (${inner.name})` };
      }
      if (state === 'half-open' && probeInFlight) {
        // A probe is already learning the truth; a health check must not pay for a second.
        return { ok: false, detail: `circuit breaker probing (${inner.name})` };
      }
      return inner.healthCheck();
    },
  };
}
