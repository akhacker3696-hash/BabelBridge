/**
 * Same-origin SPA hosting (09-DEVOPS §4.1). With WEB_DIST set, the server answers the
 * built app and its client-side routes, while unknown API paths stay JSON 404s.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTokenService } from '../src/auth/tokens.js';
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/http/app.js';
import { createLogger } from '../src/logger.js';
import { createGlossaryService } from '../src/services/glossary.js';
import { createMessageService } from '../src/services/messages.js';
import { createRoomService } from '../src/services/rooms.js';
import { createUserService } from '../src/services/users.js';
import {
  createMemoryIdempotency,
  createMemorySequence,
  createMemoryStore,
} from '../src/store/memory.js';
import { generousLimiter } from './support/generous-limits.js';

const logger = createLogger({ level: 'error', sink: () => undefined });
const webRoot = mkdtempSync(path.join(tmpdir(), 'babelbridge-web-'));
mkdirSync(path.join(webRoot, 'assets'));
writeFileSync(path.join(webRoot, 'index.html'), '<!doctype html><title>BabelBridge</title><div id="root"></div>');
writeFileSync(path.join(webRoot, 'assets', 'app.js'), 'export const app = true;');

function makeApp(webDist: string) {
  const config = loadConfig({
    DATABASE_URL: 'postgresql://babel:babel@localhost:5432/babelbridge',
    REDIS_URL: 'redis://localhost:6379/0',
    JWT_SECRET: 'local-dev-only-3f9c1a7e5b2d8c4f6a0e9b7d5c3a1f8e',
    STORE: 'memory',
    APP_ENV: 'local',
    WEB_DIST: webDist,
  } as NodeJS.ProcessEnv);
  const store = createMemoryStore();
  const tokens = createTokenService(config.jwtSecret);
  return createApp({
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
}

describe('serving the built SPA from the API process (WEB_DIST)', () => {
  let server: Server;
  let baseUrl: string;

  beforeAll(async () => {
    server = createServer(makeApp(webRoot));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('expected an IP port');
    baseUrl = `http://127.0.0.1:${(address as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(webRoot, { recursive: true, force: true });
  });

  it('serves the shell with the security headers at the root', async () => {
    const response = await fetch(`${baseUrl}/`);
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(html).toContain('id="root"');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('content-security-policy')).toContain("default-src 'self'");
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('serves static assets', async () => {
    const response = await fetch(`${baseUrl}/assets/app.js`);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('export const app');
  });

  it('falls back to index.html for a client-side route', async () => {
    const response = await fetch(`${baseUrl}/rooms/abc`);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('id="root"');
  });

  it('keeps unknown API paths as JSON 404s, never the SPA shell', async () => {
    const response = await fetch(`${baseUrl}/api/does-not-exist`);
    const body = (await response.json()) as { error: { code: string } };
    expect(response.status).toBe(404);
    expect(body.error.code).toBe('NOT_FOUND');
  });

  it('refuses to start when WEB_DIST has no index.html', () => {
    expect(() => makeApp(path.join(webRoot, 'missing'))).toThrow('WEB_DIST is set but no index.html');
  });
});
