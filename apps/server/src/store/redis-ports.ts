/**
 * Redis-backed ordering and idempotency (docs/07 §3.2, §4).
 *
 * Redis is coordination, not truth: losing a key must never lose a message. `seq` is
 * reseeded from Postgres on first use, and the Postgres unique index backstops
 * idempotency if the idem key is lost.
 */

import { AppError } from '@babelbridge/shared';
import type { Logger } from '../logger.js';
import { IDEM_TTL_SECONDS, idemKey, seqKey } from './keys.js';
import type { IdempotencyPort, SequencePort } from './ports.js';
import type { RedisClient } from './redis.js';

export type RedisClientProvider = () => Promise<RedisClient>;

export function createRedisSequence(getClient: RedisClientProvider, logger: Logger): SequencePort {
  return {
    async next(roomId, seed) {
      const client = await getClient().catch((error: unknown) => {
        throw toServiceError(error, logger, 'sequence');
      });
      const key = seqKey(roomId);
      try {
        // SETNX with the DB max: a Redis flush replays seq values otherwise.
        if ((await client.exists(key)) === 0) {
          const current = await seed();
          await client.set(key, String(current), { NX: true });
        }
        return await client.incr(key);
      } catch (error) {
        throw toServiceError(error, logger, 'sequence');
      }
    },
  };
}

export function createRedisIdempotency(
  getClient: RedisClientProvider,
  logger: Logger,
): IdempotencyPort {
  return {
    async find(userId, clientId) {
      try {
        const client = await getClient();
        return await client.get(idemKey(userId, clientId));
      } catch (error) {
        // The DB unique index still prevents duplicates; losing the fast path is
        // slower, not wrong, so this degrades instead of failing the send.
        logger.warn('idempotency.unavailable', { detail: describe(error) });
        return null;
      }
    },
    async remember(userId, clientId, messageId) {
      try {
        const client = await getClient();
        // Plain SET, not NX: a retry after a failed insert must be able to correct
        // the key to the row that actually exists.
        await client.set(idemKey(userId, clientId), messageId, { EX: IDEM_TTL_SECONDS });
      } catch (error) {
        logger.warn('idempotency.write_failed', { detail: describe(error) });
      }
    },
  };
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 120) : 'unknown error';
}

/** Never surface a driver message to the client (C-10). */
function toServiceError(error: unknown, logger: Logger, scope: string): AppError {
  if (error instanceof AppError) return error;
  logger.error('redis.unavailable', { scope, detail: describe(error) });
  return new AppError('SERVICE_UNAVAILABLE');
}
