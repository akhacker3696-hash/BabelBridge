/**
 * Rate limits (T-SEC-02, C-08, C-13, docs/05 §5).
 *
 * Two halves: the window arithmetic (a fake clock, so no test waits ten seconds) and the
 * two transports actually refusing — REST on guest auth, the socket on sends.
 */

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { io as connectClient, type Socket as ClientSocket } from 'socket.io-client';
import { afterEach, describe, expect, it } from 'vitest';
import { createTokenService } from '../src/auth/tokens.js';
import { createMemoryUsageCounter } from '../src/budget/counter.js';
import { createBudgetService } from '../src/budget/service.js';
import { loadConfig, type AppConfig } from '../src/config.js';
import { createApp } from '../src/http/app.js';
import { createLogger } from '../src/logger.js';
import { createFakeProvider } from '../src/providers/index.js';
import { createRoomEvictionHub } from '../src/realtime/eviction.js';
import { attachRealtime, type RealtimeHandle } from '../src/realtime/server.js';
import { clientIp } from '../src/security/client-ip.js';
import { createRateLimiter, DEFAULT_RATE_LIMITS } from '../src/security/rate-limit.js';
import { createAccountService } from '../src/services/accounts.js';
import { createMessageService } from '../src/services/messages.js';
import { createMessageTranslationService } from '../src/services/message-translation.js';
import { createRoomService } from '../src/services/rooms.js';
import { createGlossaryService } from '../src/services/glossary.js';
import { createUserService } from '../src/services/users.js';
import {
  createMemoryIdempotency,
  createMemorySequence,
  createMemoryStore,
} from '../src/store/memory.js';
import { createMemoryTranslationCache } from '../src/translation/cache.js';
import { createTranslationService } from '../src/translation/service.js';
import { generousLimiter } from './support/generous-limits.js';

const logger = createLogger({ level: 'error', sink: () => undefined });

const baseEnv = {
  DATABASE_URL: 'postgresql://babel:babel@localhost:5432/babelbridge',
  REDIS_URL: 'redis://localhost:6379/0',
  JWT_SECRET: 'local-dev-only-3f9c1a7e5b2d8c4f6a0e9b7d5c3a1f8e',
  STORE: 'memory',
  APP_ENV: 'local',
} as const;

const config = loadConfig(baseEnv as NodeJS.ProcessEnv);

function configWith(overrides: Record<string, string>): AppConfig {
  return loadConfig({ ...baseEnv, ...overrides } as NodeJS.ProcessEnv);
}

describe('sliding-window limiter', () => {
  it('allows exactly the limit inside one window', () => {
    let at = 1_000;
    const limiter = createRateLimiter({
      limits: { send: { limit: 3, windowMs: 10_000 } },
      now: () => at,
    });

    expect(limiter.check('send', 'user-1').allowed).toBe(true);
    expect(limiter.check('send', 'user-1').allowed).toBe(true);
    expect(limiter.check('send', 'user-1').allowed).toBe(true);
    expect(limiter.check('send', 'user-1')).toEqual({ allowed: false, retryAfterMs: 10_000 });

    // A window is not a fixed bucket: the oldest hit frees a slot when it ages out.
    at += 1;
    expect(limiter.check('send', 'user-1').allowed).toBe(false);
    at += 10_000;
    expect(limiter.check('send', 'user-1').allowed).toBe(true);
  });

  it('keeps callers independent and counts per scope', () => {
    const limiter = createRateLimiter({
      limits: { send: { limit: 1, windowMs: 60_000 }, translate: { limit: 1, windowMs: 60_000 } },
    });

    expect(limiter.check('send', 'mira').allowed).toBe(true);
    expect(limiter.check('send', 'mira').allowed).toBe(false);
    // A different key is a different allowance.
    expect(limiter.check('send', 'kenji').allowed).toBe(true);
    // So is a different scope for the same key.
    expect(limiter.check('translate', 'mira').allowed).toBe(true);
  });

  it('reports a retry delay that shrinks as the window advances', () => {
    let at = 0;
    const limiter = createRateLimiter({
      limits: { join: { limit: 1, windowMs: 60_000 } },
      now: () => at,
    });

    limiter.check('join', '203.0.113.7');
    at = 45_000;
    const decision = limiter.check('join', '203.0.113.7');

    expect(decision.allowed).toBe(false);
    expect(decision.allowed === false ? decision.retryAfterMs : 0).toBe(15_000);
  });

  it('uses the documented defaults', () => {
    expect(DEFAULT_RATE_LIMITS.send).toEqual({ limit: 10, windowMs: 10_000 });
    expect(DEFAULT_RATE_LIMITS.connect).toEqual({ limit: 10, windowMs: 60_000 });
    expect(DEFAULT_RATE_LIMITS.roomCreate).toEqual({ limit: 5, windowMs: 3_600_000 });
  });
});

type Harness = {
  readonly server: Server;
  readonly realtime: RealtimeHandle;
  readonly baseUrl: string;
};

const open: Harness[] = [];
const clients: ClientSocket[] = [];

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('expected an IP port');
  return `http://127.0.0.1:${(address as AddressInfo).port}`;
}

async function harness(
  limiter = generousLimiter(),
  appConfig: AppConfig = config,
): Promise<Harness> {
  const store = createMemoryStore();
  const tokens = createTokenService(config.jwtSecret);
  const messages = createMessageService({
    store,
    sequence: createMemorySequence(),
    idempotency: createMemoryIdempotency(),
    logger,
  });
  const budget = createBudgetService({
    counter: createMemoryUsageCounter(),
    limits: { guestMonthlyChars: 1_000_000, userMonthlyChars: 1_000_000, globalDailyChars: 1_000_000 },
    logger,
  });
  const translation = createTranslationService({
    provider: createFakeProvider(),
    cache: createMemoryTranslationCache(),
    store,
    budget,
    logger,
    maxFanoutLangs: 5,
  });
  const rooms = createRoomService({ store });
  const eviction = createRoomEvictionHub();

  const app = createApp({
    config: appConfig,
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
    accounts: createAccountService({ store, tokens, logger }),
    rooms,
    glossary: createGlossaryService({ store }),
    messages,
    eviction,
    rateLimiter: limiter,
  });

  const server = createServer(app);
  const realtime = await attachRealtime({
    httpServer: server,
    config: appConfig,
    logger,
    tokens,
    rooms,
    messages,
    translation,
    messageTranslation: createMessageTranslationService({ store, translation, messages }),
    eviction,
    rateLimiter: limiter,
  });
  const baseUrl = await listen(server);
  const opened = { server, realtime, baseUrl };
  open.push(opened);
  return opened;
}

afterEach(async () => {
  for (const client of clients.splice(0)) client.disconnect();
  for (const entry of open.splice(0)) {
    await entry.realtime.close();
    await new Promise<void>((resolve) => entry.server.close(() => resolve()));
  }
});

async function post<T>(baseUrl: string, path: string, body?: unknown): Promise<{ status: number; body: T }> {
  const response = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: (await response.json().catch(() => null)) as T };
}

type Guest = { token: string; user: { id: string } };

describe('client IP derivation (C-08, C-18)', () => {
  it('ignores X-Forwarded-For when no proxy is trusted', () => {
    expect(clientIp('198.51.100.9', '203.0.113.1', 0)).toBe('198.51.100.9');
    expect(clientIp('198.51.100.9', undefined, 0)).toBe('198.51.100.9');
    expect(clientIp('', undefined, 0)).toBe('unknown');
  });

  it('takes the address appended by the trusted proxy, not one the client prepended', () => {
    expect(clientIp('10.0.0.2', '203.0.113.7', 1)).toBe('203.0.113.7');
    expect(clientIp('10.0.0.3', '198.51.100.1, 203.0.113.7', 1)).toBe('203.0.113.7');
    expect(clientIp('10.0.0.3', '198.51.100.1, 203.0.113.7', 2)).toBe('198.51.100.1');
  });
});

describe('proxy header handling', () => {
  function guestWithIp(baseUrl: string, ip: string): Promise<Response> {
    return fetch(`${baseUrl}/api/auth/guest`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
      body: JSON.stringify({ displayName: 'Mira', language: 'pt-BR' }),
    });
  }

  it('does not let a direct client escape the per-IP cap by spoofing X-Forwarded-For', async () => {
    const limiter = createRateLimiter({ limits: { auth: { limit: 2, windowMs: 60_000 } } });
    const { baseUrl } = await harness(limiter);

    expect((await guestWithIp(baseUrl, '203.0.113.1')).status).toBe(201);
    expect((await guestWithIp(baseUrl, '203.0.113.2')).status).toBe(201);
    expect((await guestWithIp(baseUrl, '203.0.113.3')).status).toBe(429);
  });

  it('gives each real client its own bucket behind one trusted proxy', async () => {
    const limiter = createRateLimiter({ limits: { auth: { limit: 2, windowMs: 60_000 } } });
    const { baseUrl } = await harness(limiter, configWith({ TRUST_PROXY: '1' }));

    expect((await guestWithIp(baseUrl, '203.0.113.1')).status).toBe(201);
    expect((await guestWithIp(baseUrl, '203.0.113.2')).status).toBe(201);
    expect((await guestWithIp(baseUrl, '203.0.113.3')).status).toBe(201);
    expect((await guestWithIp(baseUrl, '203.0.113.3')).status).toBe(201);
    expect((await guestWithIp(baseUrl, '203.0.113.3')).status).toBe(429);
  });

  it('keys the socket connect cap by the trusted proxy client address', async () => {
    const limiter = createRateLimiter({
      limits: { connect: { limit: 1, windowMs: 60_000 }, auth: { limit: 100, windowMs: 60_000 } },
    });
    const { baseUrl } = await harness(limiter, configWith({ TRUST_PROXY: '1' }));
    const guest = await post<Guest>(baseUrl, '/api/auth/guest', {
      displayName: 'Mira',
      language: 'pt-BR',
    });

    const attempt = (ip: string): Promise<{ ok: true } | { ok: false; code: string }> =>
      new Promise((resolve) => {
        const client = connectClient(baseUrl, {
          path: '/socket.io',
          transports: ['websocket'],
          auth: { token: guest.body.token },
          forceNew: true,
          reconnection: false,
          extraHeaders: { 'x-forwarded-for': ip },
        });
        clients.push(client);
        client.once('connect', () => resolve({ ok: true }));
        client.once('connect_error', (error: Error & { data?: { code?: string } }) =>
          resolve({ ok: false, code: error.data?.code ?? 'UNKNOWN' }),
        );
      });

    expect(await attempt('203.0.113.10')).toEqual({ ok: true });
    expect(await attempt('203.0.113.11')).toEqual({ ok: true });
    expect(await attempt('203.0.113.11')).toEqual({ ok: false, code: 'RATE_LIMITED' });
  });
});

describe('REST rate limits', () => {
  it('answers 429 RATE_LIMITED with retryAfterMs once guest auth passes the cap', async () => {
    const limiter = createRateLimiter({ limits: { auth: { limit: 2, windowMs: 60_000 } } });
    const { baseUrl } = await harness(limiter);

    const first = await post<Guest>(baseUrl, '/api/auth/guest', {
      displayName: 'Mira',
      language: 'pt-BR',
    });
    const second = await post<Guest>(baseUrl, '/api/auth/guest', {
      displayName: 'Kenji',
      language: 'ja',
    });
    const third = await fetch(`${baseUrl}/api/auth/guest`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ displayName: 'Sam', language: 'de' }),
    });
    const body = (await third.json()) as {
      error: { code: string; details?: { retryAfterMs?: number } };
    };

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(third.status).toBe(429);
    expect(body.error.code).toBe('RATE_LIMITED');
    expect(body.error.details?.retryAfterMs).toBeGreaterThan(0);
    expect(third.headers.get('retry-after')).not.toBeNull();
  });

  it('stops recovery attempts past the per-IP cap', async () => {
    const limiter = createRateLimiter({
      limits: { recover: { limit: 2, windowMs: 900_000 }, auth: { limit: 100, windowMs: 60_000 } },
    });
    const { baseUrl } = await harness(limiter);

    const attempt = () =>
      post<{ error: { code: string } }>(baseUrl, '/api/auth/recover', {
        handle: 'nobody',
        recoveryCode: 'AAAA-AAAA-AAAA-AAAA',
        newPassphrase: 'correct-horse-battery',
      });

    // An unknown handle is an honest 401; the third attempt never reaches the service.
    const first = await attempt();
    const second = await attempt();
    const third = await attempt();

    expect(first.status).toBe(401);
    expect(second.status).toBe(401);
    expect(third.status).toBe(429);
    expect(third.body.error.code).toBe('RATE_LIMITED');
  });

  it('stops join attempts before they reach the store', async () => {
    const limiter = createRateLimiter({
      limits: { join: { limit: 1, windowMs: 60_000 }, auth: { limit: 100, windowMs: 60_000 } },
    });
    const { baseUrl } = await harness(limiter);
    const session = await post<Guest>(baseUrl, '/api/auth/guest', {
      displayName: 'Mira',
      language: 'pt-BR',
    });

    const join = async (code: string) =>
      fetch(`${baseUrl}/api/rooms/${code}/join`, {
        method: 'POST',
        headers: { authorization: `Bearer ${session.body.token}` },
      });

    const first = await join('ZZZZZZZZ');
    const second = await join('ZZZZZZZZ');
    const body = (await second.json()) as { error: { code: string } };

    // The first attempt reaches the service and is honestly not found; the second is
    // refused by the limiter, identically for any code.
    expect(first.status).toBe(404);
    expect(second.status).toBe(429);
    expect(body.error.code).toBe('RATE_LIMITED');
  });
});

describe('socket rate limits', () => {
  it('refuses the send past the per-user cap with an ack, and stops it reaching the store', async () => {
    const limiter = createRateLimiter({
      limits: {
        send: { limit: 2, windowMs: 60_000 },
        auth: { limit: 100, windowMs: 60_000 },
        connect: { limit: 100, windowMs: 60_000 },
      },
    });
    const { baseUrl } = await harness(limiter);
    const guest = await post<Guest>(baseUrl, '/api/auth/guest', {
      displayName: 'Mira',
      language: 'pt-BR',
    });
    const created = await fetch(`${baseUrl}/api/rooms`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${guest.body.token}`,
      },
      body: JSON.stringify({ name: 'Limit test', defaultLanguage: 'pt-BR' }),
    });
    expect(created.status).toBe(201);
    const roomId = ((await created.json()) as { room: { id: string } }).room.id;

    const client = connectClient(baseUrl, {
      path: '/socket.io',
      transports: ['websocket'],
      auth: { token: guest.body.token },
    });
    clients.push(client);
    await new Promise<void>((resolve, reject) => {
      client.on('connect', () => resolve());
      client.on('connect_error', (error) => reject(error));
    });

    await new Promise((resolve) => client.emit('room:join', { roomId, sinceSeq: null }, resolve));

    const send = (text: string) =>
      new Promise<{ ok: boolean; error?: { code: string; details?: { retryAfterMs?: number } } }>(
        (resolve) => client.emit('message:send', { clientId: crypto.randomUUID(), roomId, text }, resolve),
      );

    const first = await send('one');
    const second = await send('two');
    const third = await send('three');

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(third.ok).toBe(false);
    expect(third.error?.code).toBe('RATE_LIMITED');
    expect(third.error?.details?.retryAfterMs).toBeGreaterThan(0);
  });

  it('refuses the handshake past the per-IP connect cap', async () => {
    const limiter = createRateLimiter({
      limits: {
        connect: { limit: 2, windowMs: 60_000 },
        auth: { limit: 100, windowMs: 60_000 },
      },
    });
    const { baseUrl } = await harness(limiter);
    const guest = await post<Guest>(baseUrl, '/api/auth/guest', {
      displayName: 'Mira',
      language: 'pt-BR',
    });

    const attempt = () =>
      new Promise<{ ok: true } | { ok: false; code: string }>((resolve) => {
        const client = connectClient(baseUrl, {
          path: '/socket.io',
          transports: ['websocket'],
          auth: { token: guest.body.token },
          forceNew: true,
          reconnection: false,
        });
        clients.push(client);
        client.once('connect', () => resolve({ ok: true }));
        client.once('connect_error', (error: Error & { data?: { code?: string } }) =>
          resolve({ ok: false, code: error.data?.code ?? 'UNKNOWN' }),
        );
      });

    expect(await attempt()).toEqual({ ok: true });
    expect(await attempt()).toEqual({ ok: true });
    expect(await attempt()).toEqual({ ok: false, code: 'RATE_LIMITED' });
  });

  it('refuses the translate event past the per-user cap with an ack', async () => {
    const limiter = createRateLimiter({
      limits: {
        translate: { limit: 1, windowMs: 60_000 },
        auth: { limit: 100, windowMs: 60_000 },
        connect: { limit: 100, windowMs: 60_000 },
      },
    });
    const { baseUrl } = await harness(limiter);
    const guest = await post<Guest>(baseUrl, '/api/auth/guest', {
      displayName: 'Mira',
      language: 'pt-BR',
    });
    const created = await fetch(`${baseUrl}/api/rooms`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${guest.body.token}`,
      },
      body: JSON.stringify({ name: 'Limit test', defaultLanguage: 'pt-BR' }),
    });
    expect(created.status).toBe(201);
    const roomId = ((await created.json()) as { room: { id: string } }).room.id;

    const client = connectClient(baseUrl, {
      path: '/socket.io',
      transports: ['websocket'],
      auth: { token: guest.body.token },
    });
    clients.push(client);
    await new Promise<void>((resolve, reject) => {
      client.on('connect', () => resolve());
      client.on('connect_error', (error) => reject(error));
    });
    await new Promise((resolve) => client.emit('room:join', { roomId, sinceSeq: null }, resolve));

    type Ack = { ok: boolean; data?: { messageId: string }; error?: { code: string; details?: { retryAfterMs?: number } } };
    const sent = await new Promise<Ack>((resolve) =>
      client.emit('message:send', { clientId: crypto.randomUUID(), roomId, text: 'hello' }, resolve),
    );
    expect(sent.ok).toBe(true);
    const messageId = sent.data?.messageId ?? '';

    const translate = (targetLang: string) =>
      new Promise<Ack>((resolve) =>
        client.emit('message:translate', { messageId, targetLang }, resolve),
      );

    const first = await translate('de');
    const second = await translate('ja');

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(false);
    expect(second.error?.code).toBe('RATE_LIMITED');
    expect(second.error?.details?.retryAfterMs).toBeGreaterThan(0);
  });
});
