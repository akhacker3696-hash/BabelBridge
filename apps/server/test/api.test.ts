/**
 * REST contract tests (docs/06 §2, §6). A real HTTP listener with a real Express app and
 * the ephemeral store: no Postgres, no Redis, no network beyond loopback.
 */

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { GuestSessionDto, MeDto, MessagePageDto, RoomMembersDto } from '@babelbridge/shared';
import { createTokenService } from '../src/auth/tokens.js';
import { loadConfig } from '../src/config.js';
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
const config = loadConfig({
  DATABASE_URL: 'postgresql://babel:babel@localhost:5432/babelbridge',
  REDIS_URL: 'redis://localhost:6379/0',
  JWT_SECRET: 'local-dev-only-3f9c1a7e5b2d8c4f6a0e9b7d5c3a1f8e',
  STORE: 'memory',
  APP_ENV: 'local',
} as NodeJS.ProcessEnv);

let server: Server;
let baseUrl = '';

beforeAll(async () => {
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
    // These tests exercise the contract, not the limiter; the limits have their own test.
    rateLimiter: generousLimiter(),
  });

  server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('expected an IP listener');
  baseUrl = `http://127.0.0.1:${(address as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function call<T>(
  path: string,
  init: { method?: string; body?: unknown; token?: string } = {},
): Promise<{ status: number; body: T; headers: Headers }> {
  const headers: Record<string, string> = { accept: 'application/json' };
  if (init.body !== undefined) headers['content-type'] = 'application/json';
  if (init.token !== undefined) headers.authorization = `Bearer ${init.token}`;

  const response = await fetch(`${baseUrl}${path}`, {
    method: init.method ?? 'GET',
    headers,
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  const body = (await response.json().catch(() => null)) as T;
  return { status: response.status, body, headers: response.headers };
}

async function guest(displayName: string, language: string): Promise<GuestSessionDto> {
  const result = await call<GuestSessionDto>('/api/auth/guest', {
    method: 'POST',
    body: { displayName, language },
  });
  expect(result.status).toBe(201);
  return result.body;
}

describe('POST /api/auth/guest', () => {
  it('creates a guest and returns a usable token', async () => {
    const result = await call<GuestSessionDto>('/api/auth/guest', {
      method: 'POST',
      body: { displayName: 'Mira', language: 'pt-BR' },
    });

    expect(result.status).toBe(201);
    expect(result.body.user).toMatchObject({ displayName: 'Mira', language: 'pt-BR', isGuest: true });
    expect(result.body.token.split('.')).toHaveLength(3);
    expect(result.headers.get('cache-control')).toBe('no-store');

    const me = await call<MeDto>('/api/me', { token: result.body.token });
    expect(me.status).toBe(200);
    expect(me.body.user.id).toBe(result.body.user.id);
  });

  it('rejects an unsupported language before creating a user', async () => {
    const result = await call<{ error: { code: string; details?: { issues: { path: string }[] } } }>(
      '/api/auth/guest',
      { method: 'POST', body: { displayName: 'Mira', language: 'xx' } },
    );

    expect(result.status).toBe(400);
    expect(result.body.error.code).toBe('VALIDATION_ERROR');
    expect(result.body.error.details?.issues[0]?.path).toBe('language');
  });

  it('rejects unknown payload keys (T-SEC-01)', async () => {
    const result = await call<{ error: { code: string } }>('/api/auth/guest', {
      method: 'POST',
      body: { displayName: 'Mira', language: 'pt-BR', userId: 'self-appointed' },
    });

    expect(result.status).toBe(400);
    expect(result.body.error.code).toBe('VALIDATION_ERROR');
  });
});

describe('rooms', () => {
  it('creates a room with an 8-char code and a single owner member', async () => {
    const mira = await guest('Mira', 'pt-BR');
    const result = await call<{ room: { id: string; code: string; memberCount: number } }>(
      '/api/rooms',
      { method: 'POST', token: mira.token, body: { name: 'Design sync', defaultLanguage: 'pt-BR' } },
    );

    expect(result.status).toBe(201);
    expect(result.body.room.code).toMatch(/^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{8}$/);
    expect(result.body.room.memberCount).toBe(1);
  });

  it('joins by code, idempotently, and lists both members', async () => {
    const mira = await guest('Mira', 'pt-BR');
    const kenji = await guest('Kenji', 'ja');
    const created = await call<{ room: { code: string } }>('/api/rooms', {
      method: 'POST',
      token: mira.token,
      body: { name: 'Design sync' },
    });

    const code = created.body.room.code;
    const first = await call<RoomMembersDto>(`/api/rooms/${code}/join`, {
      method: 'POST',
      token: kenji.token,
    });
    const second = await call<RoomMembersDto>(`/api/rooms/${code.toLowerCase()}/join`, {
      method: 'POST',
      token: kenji.token,
    });

    expect(first.status).toBe(200);
    expect(first.body.members).toHaveLength(2);
    expect(second.body.members).toHaveLength(2);
  });

  it('returns 404 for an unknown code and 400 for a malformed one', async () => {
    const mira = await guest('Mira', 'pt-BR');

    const missing = await call<{ error: { code: string } }>('/api/rooms/ZZZZZZZZ/join', {
      method: 'POST',
      token: mira.token,
    });
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe('ROOM_NOT_FOUND');

    const malformed = await call<{ error: { code: string } }>('/api/rooms/nope/join', {
      method: 'POST',
      token: mira.token,
    });
    expect(malformed.status).toBe(400);
    expect(malformed.body.error.code).toBe('VALIDATION_ERROR');
  });

  /** T-ROOM-03 */
  it('answers 403 for a non-member reading history', async () => {
    const mira = await guest('Mira', 'pt-BR');
    const sam = await guest('Sam', 'de');
    const created = await call<{ room: { id: string } }>('/api/rooms', {
      method: 'POST',
      token: mira.token,
      body: { name: 'Private' },
    });

    const result = await call<{ error: { code: string } }>(
      `/api/rooms/${created.body.room.id}/messages`,
      { token: sam.token },
    );

    expect(result.status).toBe(403);
    expect(result.body.error.code).toBe('ROOM_NOT_MEMBER');
  });

  it('returns an empty history page for a fresh room', async () => {
    const mira = await guest('Mira', 'pt-BR');
    const created = await call<{ room: { id: string } }>('/api/rooms', {
      method: 'POST',
      token: mira.token,
      body: { name: 'Fresh' },
    });

    const page = await call<MessagePageDto>(`/api/rooms/${created.body.room.id}/messages`, {
      token: mira.token,
    });

    expect(page.status).toBe(200);
    expect(page.body).toEqual({ messages: [], hasMore: false, nextBeforeSeq: null });
  });
});

describe('auth boundary', () => {
  it('rejects a request without a token', async () => {
    const result = await call<{ error: { code: string } }>('/api/me');
    expect(result.status).toBe(401);
    expect(result.body.error.code).toBe('AUTH_REQUIRED');
  });

  it('rejects a tampered token', async () => {
    const mira = await guest('Mira', 'pt-BR');
    const result = await call<{ error: { code: string } }>('/api/me', {
      token: `${mira.token.slice(0, -4)}aaaa`,
    });
    expect(result.status).toBe(401);
    expect(result.body.error.code).toBe('AUTH_INVALID');
  });

  it('rejects a foreign Origin (C-18)', async () => {
    const response = await fetch(`${baseUrl}/healthz`, { headers: { origin: 'https://evil.example' } });
    expect(response.status).toBe(403);
  });
});

describe('public endpoints', () => {
  it('serves the shared language table with a cacheable header', async () => {
    const result = await call<{ languages: { code: string; nativeName: string }[] }>(
      '/api/languages',
    );

    expect(result.status).toBe(200);
    expect(result.body.languages.length).toBeGreaterThan(20);
    expect(result.headers.get('cache-control')).toContain('max-age=86400');
  });

  it('reports the ephemeral store honestly on /healthz', async () => {
    const result = await call<{ store: string; status: string }>('/healthz');
    expect(result.status).toBe(200);
    expect(result.body.store).toBe('memory');
    expect(result.body.status).toBe('ok');
  });
});
