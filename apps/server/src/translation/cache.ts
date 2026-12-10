/**
 * Content-hash translation cache (FR-25, docs/07 §4.1).
 *
 * A cache is an optimisation, never a correctness dependency: every failure here is a
 * miss, logged once, and the caller pays for one provider call instead of failing the
 * message. Failures are never cached — a recovering provider must not be hidden by a
 * negative entry.
 */

import { z } from 'zod';
import type { Logger } from '../logger.js';
import type { RedisClient } from '../store/redis.js';
import { TRANSLATION_CACHE_TTL_SECONDS } from './cache-key.js';

/**
 * Explicit `v` so a shape change is detected and treated as a miss rather than
 * crashing on parse (docs/07 §4.1).
 */
const CachedTranslationSchema = z.object({
  v: z.literal(1),
  text: z.string().min(1),
  detectedSourceLang: z.string().min(1),
  provider: z.string().min(1),
  billedChars: z.number().int().nonnegative(),
});

export type CachedTranslation = z.infer<typeof CachedTranslationSchema>;

export type TranslationCache = {
  get(key: string): Promise<CachedTranslation | null>;
  set(key: string, value: CachedTranslation): Promise<void>;
};

/** Shared by both adapters so a corrupt entry behaves identically everywhere. */
export function parseCachedTranslation(raw: string | null): CachedTranslation | null {
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const result = CachedTranslationSchema.safeParse(parsed);
  return result.success ? result.data : null;
}

export function createMemoryTranslationCache(clock: () => number = Date.now): TranslationCache {
  const entries = new Map<string, { value: CachedTranslation; expiresAt: number }>();

  return {
    async get(key) {
      const entry = entries.get(key);
      if (entry === undefined) return null;
      if (entry.expiresAt <= clock()) {
        entries.delete(key);
        return null;
      }
      return entry.value;
    },
    async set(key, value) {
      entries.set(key, { value, expiresAt: clock() + TRANSLATION_CACHE_TTL_SECONDS * 1000 });
    },
  };
}

export type RedisClientProvider = () => Promise<RedisClient>;

export function createRedisTranslationCache(
  getClient: RedisClientProvider,
  logger: Logger,
): TranslationCache {
  return {
    async get(key) {
      try {
        const client = await getClient();
        const raw = await client.get(key);
        const value = parseCachedTranslation(raw);
        if (raw !== null && value === null) {
          logger.warn('translation.cache_corrupt', { keyPrefix: 'bb:tr' });
        }
        return value;
      } catch (error) {
        logger.warn('translation.cache_read_failed', { detail: describe(error) });
        return null;
      }
    },
    async set(key, value) {
      try {
        const client = await getClient();
        // TTL is set atomically with the write: a key without one is a leak on a schedule.
        await client.set(key, JSON.stringify(value), { EX: TRANSLATION_CACHE_TTL_SECONDS });
      } catch (error) {
        logger.warn('translation.cache_write_failed', { detail: describe(error) });
      }
    },
  };
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 120) : 'unknown error';
}
