/**
 * Character counters. Redis in any real deployment; in-process when `STORE=memory`
 * keeps the whole app on one machine.
 *
 * `add` sets the TTL in the same round trip as the increment (docs/07 §4): a counter
 * without an expiry is a memory leak with a schedule.
 */

import type { Logger } from '../logger.js';
import type { RedisClient } from '../store/redis.js';

export type UsageCounter = {
  read(key: string): Promise<number>;
  /** Increments and returns the new total. */
  add(key: string, chars: number, ttlSeconds: number): Promise<number>;
  /** `SET NX` on a marker key: true only for the caller that created it. */
  claim(key: string, ttlSeconds: number): Promise<boolean>;
};

/** A corrupt or hostile value must read as zero, never as NaN or a negative. */
export function parseUsage(raw: string | number | null | undefined): number {
  if (raw === null || raw === undefined) return 0;
  const value = typeof raw === 'number' ? raw : Number.parseInt(raw, 10);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

export function createMemoryUsageCounter(clock: () => number = Date.now): UsageCounter {
  const entries = new Map<string, { value: number; expiresAt: number }>();

  const live = (key: string): { value: number; expiresAt: number } | null => {
    const entry = entries.get(key);
    if (entry === undefined) return null;
    if (entry.expiresAt <= clock()) {
      entries.delete(key);
      return null;
    }
    return entry;
  };

  return {
    async read(key) {
      return live(key)?.value ?? 0;
    },
    async add(key, chars, ttlSeconds) {
      const next = (live(key)?.value ?? 0) + chars;
      entries.set(key, { value: next, expiresAt: clock() + ttlSeconds * 1000 });
      return next;
    },
    async claim(key, ttlSeconds) {
      if (live(key) !== null) return false;
      entries.set(key, { value: 1, expiresAt: clock() + ttlSeconds * 1000 });
      return true;
    },
  };
}

export type RedisClientProvider = () => Promise<RedisClient>;

export function createRedisUsageCounter(
  getClient: RedisClientProvider,
  logger: Logger,
): UsageCounter {
  return {
    async read(key) {
      try {
        const client = await getClient();
        return parseUsage(await client.get(key));
      } catch (error) {
        // Fail closed for cost: a counter we cannot read is not "zero used".
        logger.error('budget.read_failed', { detail: describe(error) });
        throw error;
      }
    },

    async add(key, chars, ttlSeconds) {
      try {
        const client = await getClient();
        // MULTI keeps "value and TTL" together; EXPIRE refreshes the window on use.
        const replies = await client.multi().incrBy(key, chars).expire(key, ttlSeconds).exec();
        return parseUsage(replies?.[0] as string | number | null | undefined);
      } catch (error) {
        logger.error('budget.add_failed', { detail: describe(error) });
        throw error;
      }
    },

    async claim(key, ttlSeconds) {
      try {
        const client = await getClient();
        return (await client.set(key, '1', { NX: true, EX: ttlSeconds })) === 'OK';
      } catch (error) {
        // Not claiming a warning is safe: it under-notifies, it never over-spends.
        logger.warn('budget.claim_failed', { detail: describe(error) });
        return false;
      }
    },
  };
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 120) : 'unknown error';
}
