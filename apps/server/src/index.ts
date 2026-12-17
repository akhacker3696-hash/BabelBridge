/**
 * Boot: env -> logger -> dependencies -> http + realtime.
 *
 * A missing dependency is logged, not fatal, so a developer can start the server
 * before Postgres exists. `/readyz` then reports the truth and stays 503.
 */

import { createServer, type Server } from 'node:http';
import { ConfigError, loadConfig, loadDotEnv } from './config.js';
import { createTokenService } from './auth/tokens.js';
import { createMemoryUsageCounter, createRedisUsageCounter } from './budget/counter.js';
import { createBudgetService } from './budget/service.js';
import { createApp } from './http/app.js';
import { createLogger, fatal } from './logger.js';
import { createProviderRegistry } from './providers/index.js';
import { createRoomEvictionHub } from './realtime/eviction.js';
import { attachRealtime } from './realtime/server.js';
import { createRateLimiter } from './security/rate-limit.js';
import { createAccountService } from './services/accounts.js';
import { createMessageService } from './services/messages.js';
import { createGlossaryService } from './services/glossary.js';
import { createRoomService } from './services/rooms.js';
import { createRoomSettingsService } from './services/room-settings.js';
import { createTranslationFeedbackService } from './services/translation-feedback.js';
import { createRetentionService } from './services/retention.js';
import { startRetentionJob, type RetentionJob } from './jobs/retention-job.js';
import { createUserService } from './services/users.js';
import { createDatabaseHandle } from './store/db.js';
import { createMessageTranslationService } from './services/message-translation.js';
import { createMemoryIdempotency, createMemorySequence, createMemoryStore } from './store/memory.js';
import { createPrismaStore } from './store/prisma-store.js';
import { createRedisHandle } from './store/redis.js';
import { createRedisIdempotency, createRedisSequence } from './store/redis-ports.js';
import { createShutdown } from './shutdown.js';
import {
  createMemoryTranslationCache,
  createRedisTranslationCache,
} from './translation/cache.js';
import { createTranslationService } from './translation/service.js';
import { createInFlightTracker } from './util/in-flight.js';

const startedAt = Date.now();

async function main(): Promise<void> {
  loadDotEnv();

  let config;
  try {
    config = loadConfig();
  } catch (error) {
    if (error instanceof ConfigError) {
      fatal(`\n${error.message}\n\nCopy .env.example to .env and fill in the values.\n`);
      process.exit(1);
    }
    throw error;
  }

  const logger = createLogger({ level: config.logLevel, base: { app: 'babelbridge' } });
  process.on('unhandledRejection', (reason) => {
    logger.error('process.unhandled_rejection', {
      detail: reason instanceof Error ? reason.message : 'unknown',
    });
  });
  process.on('uncaughtException', (error) => {
    logger.error('process.uncaught_exception', { detail: error.message });
    process.exit(1);
  });

  const database = createDatabaseHandle(config.databaseUrl, logger);
  const redis = createRedisHandle(config.redisUrl, logger);
  // Every translator this deployment can reach, for the per-room choice (Phase 6.6).
  const providers = createProviderRegistry(config, logger);
  const provider = providers.defaultProvider;

  // Postgres + Redis in any real deployment. `memory` exists so the skeleton runs
  // without Docker; config refuses it outside local development and /healthz says so.
  const isEphemeral = config.storeMode === 'memory';
  const store = isEphemeral ? createMemoryStore() : createPrismaStore(database.prisma, logger);
  const sequence = isEphemeral
    ? createMemorySequence()
    : createRedisSequence(() => redis.ensureClient(), logger);
  const idempotency = isEphemeral
    ? createMemoryIdempotency()
    : createRedisIdempotency(() => redis.ensureClient(), logger);

  const translationCache = isEphemeral
    ? createMemoryTranslationCache()
    : createRedisTranslationCache(() => redis.ensureClient(), logger);
  const usageCounter = isEphemeral
    ? createMemoryUsageCounter()
    : createRedisUsageCounter(() => redis.ensureClient(), logger);
  const budget = createBudgetService({ counter: usageCounter, limits: config.budget, logger });

  // A `sid` token is checked against the session row, so sign-out can revoke it (ADR-018).
  const tokens = createTokenService(config.jwtSecret, {
    isActive: (sessionId) => store.isSessionActive(sessionId),
  });
  const users = createUserService({ store, tokens });
  const accounts = createAccountService({ store, tokens, logger });
  const rooms = createRoomService({ store });
  const glossary = createGlossaryService({ store });
  const roomSettings = createRoomSettingsService({ store, available: providers.available });
  const translationFeedback = createTranslationFeedbackService({ store });
  const messages = createMessageService({ store, sequence, idempotency, logger });
  const translation = createTranslationService({
    provider,
    cache: translationCache,
    store,
    budget,
    logger,
    maxFanoutLangs: config.limits.maxFanoutLangs,
    timeoutMs: config.providerTimeoutMs,
    providers,
  });
  const messageTranslation = createMessageTranslationService({
    store,
    translation,
    messages,
  });

  // Retention and archival (Phase 6.9). One timer in one instance; a pass is idempotent,
  // so a crash midway costs a retry, never a half-deleted room.
  let retentionJob: RetentionJob | null = null;
  if (config.enableRetentionJob) {
    retentionJob = startRetentionJob({
      service: createRetentionService({
        store,
        logger,
        messageRetentionDays: config.limits.messageRetentionDays,
      }),
      logger,
    });
    logger.info('retention.enabled', {
      messageRetentionDays: config.limits.messageRetentionDays,
      store: config.storeMode,
    });
    if (isEphemeral) {
      logger.warn('retention.ephemeral_store', {
        detail: 'STORE=memory forgets everything on restart; the job still prunes the live process.',
      });
    }
  }

  logger.info('boot.config', {
    appEnv: config.appEnv,
    port: config.port,
    host: config.host,
    store: config.storeMode,
    provider: config.provider,
    logLevel: config.logLevel,
    version: config.version,
    commit: config.commit,
  });

  if (isEphemeral) {
    logger.warn('boot.ephemeral_store', {
      detail: 'STORE=memory keeps nothing after a restart. Use docker compose + STORE=postgres.',
    });
  } else {
    const [dbState, redisState] = await Promise.all([database.probe(), redis.probe()]);
    if (!dbState.ok || !redisState.ok) {
      logger.warn('boot.degraded', {
        db: dbState.ok ? 'ok' : (dbState.detail ?? 'down'),
        redis: redisState.ok ? 'ok' : (redisState.detail ?? 'down'),
        hint: 'Start the datastores with: docker compose up -d',
      });
    }
  }

  // One hub shared by the REST route and the socket layer: leaving must stop delivery.
  const eviction = createRoomEvictionHub();
  // One limiter for both transports, so the same caller shares one allowance.
  const rateLimiter = createRateLimiter({ limits: config.rateLimits });

  const app = createApp({
    config,
    logger,
    startedAt,
    providerName: provider.name,
    probes: {
      db: () =>
        isEphemeral
          ? Promise.resolve({ ok: true, detail: 'in-process store (ephemeral)' })
          : database.probe(),
      redis: () =>
        isEphemeral ? Promise.resolve({ ok: true, detail: 'in-process (ephemeral)' }) : redis.probe(),
      provider: () => provider.healthCheck(),
      // Truthful count, or null when the counter cannot be read.
      budgetUsedToday: () => budget.globalUsedToday().catch(() => null),
    },
    tokens,
    users,
    accounts,
    rooms,
    messages,
    glossary,
    roomSettings,
    translationFeedback,
    eviction,
    rateLimiter,
  });

  const server: Server = createServer(app);
  // Counts sends that have begun persisting, so a deploy drains instead of dropping.
  const inFlight = createInFlightTracker();
  const realtime = await attachRealtime({
    httpServer: server,
    config,
    logger,
    tokens,
    rooms,
    messages,
    translation,
    messageTranslation,
    eviction,
    rateLimiter,
    inFlight,
  });

  server.listen(config.port, config.host, () => {
    logger.info('boot.listening', {
      url: `http://${config.host}:${config.port}`,
      health: `http://${config.host}:${config.port}/healthz`,
      socket: '/socket.io',
    });
  });

  server.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code === 'EADDRINUSE') {
      fatal(
        `Port ${config.port} is already in use. Stop the other process or set PORT to a free port.`,
      );
    } else {
      fatal(`Server error: ${error.message}`);
    }
    process.exit(1);
  });

  const shutdown = createShutdown({
    logger,
    inFlight,
    // NFR-11: a client that only sees a dropped connection cannot tell a deploy from a
    // bad network. The notice lets it say "Updating…" and reconnect on its own.
    notifyRestarting: () => {
      realtime.io.emit('system:notice', {
        level: 'warn',
        code: 'SERVER_RESTARTING',
        message: "Updating — you'll reconnect automatically.",
      });
    },
    closeHttp: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
    closeRealtime: () => realtime.close(),
    // Stop the maintenance timer before the store it reads from is closed.
    releaseDependencies: () => [
      retentionJob?.stop() ?? Promise.resolve(),
      redis.close(),
      store.close(),
    ],
    exit: (code) => process.exit(code),
  });

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((error: unknown) => {
  fatal(error instanceof Error ? `Fatal: ${error.message}` : 'Fatal: unknown error');
  process.exit(1);
});
