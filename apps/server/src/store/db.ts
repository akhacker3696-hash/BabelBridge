/**
 * Postgres is the source of truth (ADR-007). The probe runs a real query, not a TCP
 * connect: an open port with a bad password must read as `down` (05-SECURITY C-21).
 */

import { PrismaClient } from '@prisma/client';
import type { Logger } from '../logger.js';
import type { DependencyState } from '../providers/index.js';
import { TimeoutError, withTimeout } from '../util/timeout.js';

export type DatabaseHandle = {
  readonly prisma: PrismaClient;
  probe(): Promise<DependencyState>;
  close(): Promise<void>;
};

const PROBE_TIMEOUT_MS = 1_500;

export function createDatabaseHandle(databaseUrl: string, logger: Logger): DatabaseHandle {
  const prisma = new PrismaClient({
    datasources: { db: { url: databaseUrl } },
    log: [{ emit: 'event', level: 'error' }],
  });

  let lastErrorLogged = 0;
  prisma.$on('error', (event) => {
    const now = Date.now();
    if (now - lastErrorLogged < 30_000) return;
    lastErrorLogged = now;
    // Prisma messages can embed the connection string; log only the code.
    logger.warn('db.error', { detail: event.message.slice(0, 120).replace(/postgres(ql)?:\/\/\S+/g, '[url]') });
  });

  return {
    prisma,
    async probe() {
      try {
        await withTimeout(prisma.$queryRaw`SELECT 1`, PROBE_TIMEOUT_MS);
        return { ok: true };
      } catch (error) {
        return {
          ok: false,
          detail: error instanceof Error ? describePrismaError(error) : 'unreachable',
        };
      }
    },
    async close() {
      await prisma.$disconnect().catch(() => undefined);
    },
  };
}

/** Never echo a connection string or a stack (C-10). */
function describePrismaError(error: Error): string {
  if (error instanceof TimeoutError) return 'query timeout';
  if (error.message.includes('Authentication failed')) return 'authentication failed';
  if (error.message.includes('ECONNREFUSED')) return 'connection refused';
  if (error.message.includes('ENOTFOUND')) return 'host not found';
  if (/P1001/.test(error.message)) return 'unreachable';
  return 'query failed';
}
