/**
 * App factory. Dependencies are injected so tests can drive every route without a
 * Postgres or Redis (08-TESTING §2).
 */

import { existsSync } from 'node:fs';
import path from 'node:path';
import express from 'express';
import type { Express } from 'express';
import type { AppConfig } from '../config.js';
import type { Logger } from '../logger.js';
import type { DependencyState } from '../providers/index.js';
import type { GlossaryService } from '../services/glossary.js';
import type { MessageService } from '../services/messages.js';
import type { RoomService } from '../services/rooms.js';
import type { RoomSettingsService } from '../services/room-settings.js';
import type { TranslationFeedbackService } from '../services/translation-feedback.js';
import type { UserService } from '../services/users.js';
import type { AccountService } from '../services/accounts.js';
import type { TokenService } from '../auth/tokens.js';
import { NOOP_ROOM_EVICTOR, type RoomEvictor } from '../realtime/eviction.js';
import { requireAuth } from './auth.js';
import { buildHealthReport } from './health.js';
import { corsAllowlist, errorHandler, notFound, rateLimit, requestId, securityHeaders } from './middleware.js';
import { createRateLimiter, type RateLimiter } from '../security/rate-limit.js';
import { allowedOrigins } from './origins.js';
import { authRoutes } from './routes/auth.js';
import { languageRoutes } from './routes/languages.js';
import { meRoutes } from './routes/me.js';
import { roomRoutes } from './routes/rooms.js';

export type HealthProbes = {
  readonly db: () => Promise<DependencyState>;
  readonly redis: () => Promise<DependencyState>;
  readonly provider: () => Promise<DependencyState>;
  readonly budgetUsedToday: () => Promise<number | null>;
};

export type AppDeps = {
  readonly config: AppConfig;
  readonly logger: Logger;
  readonly probes: HealthProbes;
  readonly providerName: string;
  readonly startedAt: number;
  readonly tokens: TokenService;
  readonly users: UserService;
  /** Phase 6.3 (ADR-018). Optional so an HTTP-only test can skip the account slice. */
  readonly accounts?: AccountService;
  readonly rooms: RoomService;
  readonly messages: MessageService;
  /** Phase 6.2: the room's own terms (FR-44). */
  readonly glossary: GlossaryService;
  /** Phase 6.6: per-room translator choice. Optional for HTTP-only tests. */
  readonly roomSettings?: RoomSettingsService;
  /** Phase 6.6: readers flag a translation as wrong. Optional for HTTP-only tests. */
  readonly translationFeedback?: TranslationFeedbackService;
  /** Present once the socket layer is attached; HTTP-only callers get a no-op. */
  readonly eviction?: RoomEvictor;
  /** Shared with the socket layer so both count the same caller (C-08). */
  readonly rateLimiter?: RateLimiter;
};

export function createApp(deps: AppDeps): Express {
  const { config, logger, probes } = deps;
  const app = express();

  app.disable('x-powered-by');
  // Only trust X-Forwarded-For when the deployment says a proxy sits in front.
  app.set('trust proxy', config.trustProxy === 0 ? false : config.trustProxy);

  const rateLimiter = deps.rateLimiter ?? createRateLimiter({ limits: config.rateLimits });

  app.use(requestId());
  app.use(
    securityHeaders({ appOrigin: config.appOrigin, hsts: config.appEnv !== 'local' }),
  );
  app.use(corsAllowlist(allowedOrigins(config.appOrigin, config.appEnv), logger));
  app.use(express.json({ limit: '32kb' }));

  const report = async () => {
    // allSettled: one sick dependency must not stop us reporting the others.
    const [db, redis, provider, budgetUsedToday] = await Promise.all([
      probes.db().catch((): DependencyState => ({ ok: false, detail: 'probe failed' })),
      probes.redis().catch((): DependencyState => ({ ok: false, detail: 'probe failed' })),
      probes.provider().catch((): DependencyState => ({ ok: false, detail: 'probe failed' })),
      probes.budgetUsedToday().catch(() => null),
    ]);

    return buildHealthReport({
      appEnv: config.appEnv,
      version: config.version,
      commit: config.commit,
      uptimeSec: (Date.now() - deps.startedAt) / 1000,
      store: config.storeMode,
      db,
      redis,
      providers: [{ name: deps.providerName, ...provider }],
      budget: { globalUsedToday: budgetUsedToday, globalCap: config.budget.globalDailyChars },
      limits: {
        maxMessageLength: config.limits.maxMessageLength,
        maxFanoutLangs: config.limits.maxFanoutLangs,
        sendPer10s: rateLimiter.limits.send.limit,
      },
    });
  };

  app.get('/healthz', async (req, res) => {
    const result = await report();
    // Liveness: 200 while the process can answer, even when degraded.
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json({ ...result.body, requestId: req.id });
    logger.debug('health.liveness', { requestId: req.id, status: result.body.status });
  });

  app.get('/readyz', async (req, res) => {
    const result = await report();
    res.setHeader('Cache-Control', 'no-store');
    res.status(result.httpStatus).json({ ...result.body, requestId: req.id });
    if (!result.ready) {
      logger.warn('health.not_ready', {
        requestId: req.id,
        db: result.body.db,
        redis: result.body.redis,
      });
    }
  });

  // Limits sit in front of the route, so a refused call never touches the store.
  app.use('/api/auth/guest', rateLimit(rateLimiter, 'auth'));
  // Sign-in and sign-up share the guest allowance: both are credential attempts (C-08).
  app.use('/api/auth/sign-in', rateLimit(rateLimiter, 'auth'));
  app.use('/api/auth/sign-up', rateLimit(rateLimiter, 'auth'));
  // Recovery has no token to key on, so it gets its own tighter per-IP allowance (docs/05 §5).
  app.use('/api/auth/recover', rateLimit(rateLimiter, 'recover'));
  app.use(
    '/api/auth',
    authRoutes({
      users: deps.users,
      tokens: deps.tokens,
      ...(deps.accounts === undefined ? {} : { accounts: deps.accounts }),
    }),
  );
  app.use('/api/languages', languageRoutes());
  app.use('/api/me', requireAuth(deps.tokens), meRoutes(deps.users, deps.accounts));
  app.use(
    '/api/rooms',
    requireAuth(deps.tokens),
    roomRoutes({
      rooms: deps.rooms,
      messages: deps.messages,
      glossary: deps.glossary,
      eviction: deps.eviction ?? NOOP_ROOM_EVICTOR,
      rateLimiter,
      ...(deps.roomSettings === undefined ? {} : { settings: deps.roomSettings }),
      ...(deps.translationFeedback === undefined
        ? {}
        : { feedback: deps.translationFeedback }),
    }),
  );

  // Same-origin SPA hosting (09-DEVOPS §4.1): one public origin covers REST, WebSocket
  // and the static bundle, so CORS stays tight and the client's relative URLs work.
  if (config.webDist !== undefined) {
    const webRoot = path.resolve(config.webDist);
    const indexPath = path.join(webRoot, 'index.html');
    if (!existsSync(indexPath)) {
      throw new Error(`WEB_DIST is set but no index.html exists at ${indexPath}.`);
    }
    app.use(express.static(webRoot, { index: false }));
    app.get('*', (req, res, next) => {
      // Unknown API paths stay the JSON 404 envelope, never the SPA shell.
      if (req.path === '/api' || req.path.startsWith('/api/')) {
        next();
        return;
      }
      res.setHeader('Cache-Control', 'no-store');
      res.sendFile(indexPath);
    });
  }

  app.use(notFound());
  app.use(errorHandler(logger));

  return app;
}
