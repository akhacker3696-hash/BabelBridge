/**
 * Security headers (C-19, T-11). Checked on the response, not on the config: a header that
 * exists only in a variable protects nobody.
 */

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTokenService } from '../src/auth/tokens.js';
import { loadConfig, type AppConfig } from '../src/config.js';
import { createApp } from '../src/http/app.js';
import { createLogger } from '../src/logger.js';
import { createMessageService } from '../src/services/messages.js';
import { createRoomService } from '../src/services/rooms.js';
import { createGlossaryService } from '../src/services/glossary.js';
import { createUserService } from '../src/services/users.js';
import {
  createMemoryIdempotency,
  createMemorySequence,
  createMemoryStore,
} from '../src/store/memory.js';
import { generousLimiter } from './support/generous-limits.js';

const logger = createLogger({ level: 'error', sink: () => undefined });

function configFor(overrides: Record<string, string>): AppConfig {
  return loadConfig({
    DATABASE_URL: 'postgresql://babel:babel@localhost:5432/babelbridge',
    REDIS_URL: 'redis://localhost:6379/0',
    JWT_SECRET: 'local-dev-only-3f9c1a7e5b2d8c4f6a0e9b7d5c3a1f8e',
    STORE: 'memory',
    ...overrides,
  } as NodeJS.ProcessEnv);
}

async function start(config: AppConfig): Promise<{ server: Server; baseUrl: string }> {
  const store = createMemoryStore();
  const tokens = createTokenService(config.jwtSecret);
  const app = createApp({
    config,
    logger,
    startedAt: Date.now(),
    providerName: 'fake',
    probes: {
      db: async () => ({ ok: true }),
      redis: async () => ({ ok: true }),
      provider: async () => ({ ok: true }),
      budgetUsedToday: async () => null,
    },
    tokens,
    users: createUserService({ store, tokens }),
    rooms: createRoomService({ store }),
    glossary: createGlossaryService({ store }),
    messages: createMessageService({
      store,
      sequence: createMemorySequence(),
      idempotency: createMemoryIdempotency(),
      logger,
    }),
    rateLimiter: generousLimiter(),
  });

  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('expected an IP port');
  return { server, baseUrl: `http://127.0.0.1:${(address as AddressInfo).port}` };
}

describe('a deployed environment', () => {
  let server: Server;
  let headers: Headers;

  beforeAll(async () => {
    const started = await start(
      configFor({ APP_ENV: 'preview', APP_ORIGIN: 'https://app.babelbridge.example' }),
    );
    server = started.server;
    headers = (await fetch(`${started.baseUrl}/healthz`)).headers;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('sends a CSP that forbids inline script, eval and framing', () => {
    const policy = headers.get('content-security-policy');

    expect(policy).not.toBeNull();
    expect(policy).toContain("default-src 'self'");
    expect(policy).toContain("script-src 'self'");
    expect(policy).toContain("object-src 'none'");
    expect(policy).toContain("frame-ancestors 'none'");
    expect(policy).toContain("base-uri 'none'");
    // The documented Tailwind compromise, and nothing more.
    expect(policy).toContain("style-src 'self' 'unsafe-inline'");
    expect(policy).not.toContain('unsafe-eval');
  });

  it('lets the app reach its own origin over http and websocket', () => {
    const policy = headers.get('content-security-policy') ?? '';

    expect(policy).toContain('https://app.babelbridge.example');
    expect(policy).toContain('wss://app.babelbridge.example');
  });

  it('pins transport and content handling', () => {
    expect(headers.get('strict-transport-security')).toBe('max-age=31536000; includeSubDomains');
    expect(headers.get('x-content-type-options')).toBe('nosniff');
    expect(headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
    expect(headers.get('x-frame-options')).toBe('DENY');
    expect(headers.get('permissions-policy')).toBe('camera=(), microphone=(), geolocation=()');
    expect(headers.get('x-powered-by')).toBeNull();
  });
});

describe('local development', () => {
  it('omits HSTS, which browsers ignore over plain http anyway', async () => {
    const started = await start(configFor({ APP_ENV: 'local' }));
    try {
      const response = await fetch(`${started.baseUrl}/healthz`);
      expect(response.headers.get('strict-transport-security')).toBeNull();
      expect(response.headers.get('content-security-policy')).toContain("default-src 'self'");
    } finally {
      await new Promise<void>((resolve) => started.server.close(() => resolve()));
    }
  });
});
