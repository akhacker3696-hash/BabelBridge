/**
 * Redis is coordination and speed, not truth (ADR-007). Phase 0 only needs a
 * truthful readiness probe; P1 adds the pub/sub pair for the Socket.IO adapter.
 */

import { createClient } from 'redis';
import type { Logger } from '../logger.js';
import type { DependencyState } from '../providers/index.js';
import { TimeoutError, withTimeout } from '../util/timeout.js';

export type RedisClient = ReturnType<typeof createClient>;

export type RedisHandle = {
  probe(): Promise<DependencyState>;
  /** Connects on demand and returns a client that is ready to issue commands. */
  ensureClient(): Promise<RedisClient>;
  /** Null until the first successful connect. */
  readonly client: RedisClient | null;
  close(): Promise<void>;
};

const PROBE_TIMEOUT_MS = 1_500;

function describeRedisError(error: unknown): string {
  if (error instanceof TimeoutError) return 'timeout';
  if (error instanceof Error) {
    const message = error.message.trim();
    if (message.length > 0) return message;
  }
  return 'unreachable';
}

export function createRedisHandle(redisUrl: string, logger: Logger): RedisHandle {
  let client: ReturnType<typeof createClient> | null = null;
  let lastErrorLogged = 0;
  let connecting: Promise<void> | null = null;

  const logErrorOnce = (error: unknown): void => {
    const now = Date.now();
    if (now - lastErrorLogged < 30_000) return;
    lastErrorLogged = now;
    logger.warn('redis.error', { detail: describeRedisError(error) });
  };

  const ensureConnected = async (): Promise<RedisClient> => {
    if (client === null) {
      client = createClient({
        url: redisUrl,
        socket: {
          connectTimeout: PROBE_TIMEOUT_MS,
          // Bound reconnection: a probe should fail, not queue forever.
          reconnectStrategy: (retries) => (retries >= 2 ? new Error('redis unavailable') : 250),
        },
      });
      client.on('error', logErrorOnce);
    }
    if (!client.isOpen) {
      // Coalesce concurrent probes into one connect attempt.
      connecting ??= client
        .connect()
        .then(() => undefined)
        .finally(() => {
          connecting = null;
        });
      await connecting;
    }
    return client;
  };

  return {
    get client() {
      return client !== null && client.isReady ? client : null;
    },
    async ensureClient() {
      // A send waits at most a few hundred ms for Redis before reporting unavailability.
      return withTimeout(ensureConnected(), PROBE_TIMEOUT_MS);
    },
    async probe() {
      try {
        const active = await withTimeout(ensureConnected(), PROBE_TIMEOUT_MS);
        await withTimeout(active.ping(), PROBE_TIMEOUT_MS);
        return { ok: true };
      } catch (error) {
        return { ok: false, detail: describeRedisError(error) };
      }
    },
    async close() {
      if (client !== null && client.isOpen) {
        await client.quit().catch(() => undefined);
      }
    },
  };
}
