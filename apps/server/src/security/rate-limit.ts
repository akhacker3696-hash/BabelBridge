/**
 * Rate limits (05-SECURITY §5, C-08, C-13).
 *
 * A sliding window per `(scope, key)`: each hit is a timestamp, and a hit is refused when
 * the window already holds `limit` of them. A fixed window would let a caller send
 * `2 × limit` messages around a boundary; this never can.
 *
 * In-process, like presence (ADR-015): limits are per node until the Redis adapter lands
 * in P3 3.1. The cost of that is a second node granting its own allowance, not a bypass —
 * the per-user character budget is still the hard stop on spend.
 *
 * Identity is always the caller's, never the payload's: an IP for pre-auth routes, the
 * verified `user.id` for anything past the handshake (02-RULES §7).
 */

import { AppError } from '@babelbridge/shared';

export type RateLimitScope =
  | 'connect'
  | 'auth'
  | 'recover'
  | 'roomCreate'
  | 'join'
  | 'send'
  | 'roomMessage'
  | 'translate';

export type RateLimitRule = {
  readonly limit: number;
  readonly windowMs: number;
};

export type RateLimits = Readonly<Record<RateLimitScope, RateLimitRule>>;

/** The numbers in docs/05 §5, in one place so a test can assert what production uses. */
export const DEFAULT_RATE_LIMITS: RateLimits = {
  connect: { limit: 10, windowMs: 60_000 },
  auth: { limit: 10, windowMs: 60_000 },
  // Recovery is a credential guess with no token in hand: 5 per 15 min per IP.
  recover: { limit: 5, windowMs: 900_000 },
  roomCreate: { limit: 5, windowMs: 3_600_000 },
  join: { limit: 20, windowMs: 60_000 },
  send: { limit: 10, windowMs: 10_000 },
  roomMessage: { limit: 60, windowMs: 60_000 },
  translate: { limit: 30, windowMs: 60_000 },
};

export type RateLimitDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly retryAfterMs: number };

export type RateLimiter = {
  check(scope: RateLimitScope, key: string): RateLimitDecision;
  readonly limits: RateLimits;
  /** Tests only; nothing in the request path resets a limiter. */
  reset(): void;
};

/** Distinct keys held before the oldest is dropped; a shape backstop, not a policy. */
const DEFAULT_MAX_KEYS = 10_000;

export function createRateLimiter(
  options: {
    readonly limits?: Partial<RateLimits>;
    readonly now?: () => number;
    readonly maxKeys?: number;
  } = {},
): RateLimiter {
  const limits: RateLimits = { ...DEFAULT_RATE_LIMITS, ...options.limits };
  const now = options.now ?? Date.now;
  const maxKeys = options.maxKeys ?? DEFAULT_MAX_KEYS;
  /** `scope:key` → hit timestamps, oldest first. */
  const hits = new Map<string, number[]>();

  return {
    limits,

    check(scope, key) {
      const rule = limits[scope];
      const at = now();
      const bucketKey = `${scope}:${key}`;
      const timestamps = hits.get(bucketKey) ?? [];

      // A hit that has left the window no longer counts, and an empty bucket is dropped
      // so a long-lived process cannot accumulate one array per visitor forever.
      while (timestamps.length > 0 && (timestamps[0] ?? 0) <= at - rule.windowMs) {
        timestamps.shift();
      }

      if (timestamps.length >= rule.limit) {
        const oldest = timestamps[0] ?? at;
        return {
          allowed: false,
          // At least 1 ms: a caller told to retry in 0 s hammers immediately.
          retryAfterMs: Math.max(1, oldest + rule.windowMs - at),
        };
      }

      timestamps.push(at);
      hits.set(bucketKey, timestamps);

      if (hits.size > maxKeys) {
        // Drop the least recently inserted key, never the whole map: clearing everything
        // would hand every attacker a fresh allowance at once.
        const oldestKey = hits.keys().next().value;
        if (oldestKey !== undefined && oldestKey !== bucketKey) hits.delete(oldestKey);
      }

      return { allowed: true };
    },

    reset() {
      hits.clear();
    },
  };
}

/** Refuse with the documented error: `RATE_LIMITED` plus `retryAfterMs` (C-08). */
export function assertWithinLimit(
  limiter: RateLimiter,
  scope: RateLimitScope,
  key: string,
): void {
  const decision = limiter.check(scope, key);
  if (decision.allowed) return;
  throw new AppError('RATE_LIMITED', undefined, { retryAfterMs: decision.retryAfterMs });
}
