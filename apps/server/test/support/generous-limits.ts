/**
 * Behaviour tests (rooms, realtime, retries) are not rate-limit tests. They still must run
 * through a real limiter, so this one is real but never bites: the socket harness opens
 * dozens of connections from loopback, which a production `connect` limit would refuse.
 */

import { createRateLimiter, type RateLimiter } from '../../src/security/rate-limit.js';

const NEVER = { limit: 1_000_000, windowMs: 1_000 } as const;

export function generousLimiter(): RateLimiter {
  return createRateLimiter({
    limits: {
      connect: NEVER,
      auth: NEVER,
      recover: NEVER,
      roomCreate: NEVER,
      join: NEVER,
      send: NEVER,
      roomMessage: NEVER,
      translate: NEVER,
    },
  });
}
