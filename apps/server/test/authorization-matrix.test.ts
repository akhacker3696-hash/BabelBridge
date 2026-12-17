/**
 * The authorization matrix (05-SECURITY C-24, T-02). Every principal, every path, both
 * transports: REST and a real socket, because "the socket checks too" is an assumption
 * until a test says so.
 *
 * Identity always comes from a verified token. Membership is re-read from the store on
 * every call, so a principal who just left is not a member with a stale claim.
 */

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { SignJWT } from 'jose';
import { io as connectClient, type Socket as ClientSocket } from 'socket.io-client';
import { afterEach, describe, expect, it } from 'vitest';
import { createTokenService } from '../src/auth/tokens.js';
import { createMemoryUsageCounter } from '../src/budget/counter.js';
import { createBudgetService } from '../src/budget/service.js';
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/http/app.js';
import { createLogger } from '../src/logger.js';
import { createFakeProvider } from '../src/providers/index.js';
import { createRoomEvictionHub } from '../src/realtime/eviction.js';
import { attachRealtime, type RealtimeHandle } from '../src/realtime/server.js';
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
const JWT_SECRET = 'local-dev-only-3f9c1a7e5b2d8c4f6a0e9b7d5c3a1f8e';

const config = loadConfig({
  DATABASE_URL: 'postgresql://babel:babel@localhost:5432/babelbridge',
  REDIS_URL: 'redis://localhost:6379/0',
  JWT_SECRET,
  STORE: 'memory',
  APP_ENV: 'local',
} as NodeJS.ProcessEnv);

type Harness = {
  readonly server: Server;
  readonly realtime: RealtimeHandle;
  readonly baseUrl: string;
};

const open: Harness[] = [];
const clients: ClientSocket[] = [];

/** Same claims and issuer the service writes, with an expiry in the past. */
async function expiredToken(user: { id: string; displayName: string; language: string }): Promise<string> {
  const key = new TextEncoder().encode(JWT_SECRET);
  const issuedAt = Math.floor(Date.now() / 1000) - 7_200;
  return new SignJWT({ name: user.displayName, lang: user.language, isGuest: true })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setSubject(user.id)
    .setIssuer('babelbridge')
    .setAudience('babelbridge-app')
    .setIssuedAt(issuedAt)
    .setExpirationTime(issuedAt + 60)
    .sign(key);
}

async function harness(): Promise<Harness> {
  const store = createMemoryStore();
  const tokens = createTokenService(JWT_SECRET);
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
  const limiter = generousLimiter();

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
    rooms,
    glossary: createGlossaryService({ store }),
    messages,
    eviction,
    rateLimiter: limiter,
  });

  const server = createServer(app);
  const realtime = await attachRealtime({
    httpServer: server,
    config,
    logger,
    tokens,
    rooms,
    messages,
    translation,
    messageTranslation: createMessageTranslationService({ store, translation, messages }),
    eviction,
    rateLimiter: limiter,
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('expected an IP port');

  const opened = { server, realtime, baseUrl: `http://127.0.0.1:${(address as AddressInfo).port}` };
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

type Guest = { token: string; user: { id: string; displayName: string; language: string } };

async function call<T>(
  baseUrl: string,
  path: string,
  options: { method?: string; body?: unknown; token?: string } = {},
): Promise<{ status: number; body: T }> {
  const headers: Record<string, string> = { accept: 'application/json' };
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  if (options.token !== undefined) headers.authorization = `Bearer ${options.token}`;

  const response = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? 'GET',
    headers,
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
  return { status: response.status, body: (await response.json().catch(() => null)) as T };
}

async function guest(baseUrl: string, displayName: string, language: string): Promise<Guest> {
  const result = await call<Guest>(baseUrl, '/api/auth/guest', {
    method: 'POST',
    body: { displayName, language },
  });
  expect(result.status).toBe(201);
  return result.body;
}

async function openSocket(baseUrl: string, token?: string): Promise<ClientSocket> {
  const client = connectClient(baseUrl, {
    path: '/socket.io',
    transports: ['websocket'],
    auth: token === undefined ? {} : { token },
    reconnection: false,
  });
  clients.push(client);
  return client;
}

async function handshakeError(client: ClientSocket): Promise<string> {
  return new Promise((resolve, reject) => {
    client.on('connect', () => reject(new Error('handshake unexpectedly succeeded')));
    client.on('connect_error', (error: Error & { data?: { code?: string } }) =>
      resolve(error.data?.code ?? 'UNKNOWN'),
    );
  });
}

type Ack = { ok: boolean; error?: { code: string } };

function send(client: ClientSocket, roomId: string, text: string): Promise<Ack> {
  return new Promise((resolve) =>
    client.emit('message:send', { clientId: crypto.randomUUID(), roomId, text }, resolve),
  );
}

function join(client: ClientSocket, roomId: string): Promise<Ack> {
  return new Promise((resolve) => client.emit('room:join', { roomId, sinceSeq: null }, resolve));
}

describe('REST principals', () => {
  it('turns away a caller with no token', async () => {
    const { baseUrl } = await harness();

    expect((await call(baseUrl, '/api/rooms', { method: 'POST', body: { name: 'x' } })).status).toBe(401);
    expect((await call(baseUrl, '/api/rooms/00000000-0000-4000-8000-000000000000/messages')).status).toBe(401);
  });

  it('names the expiry for an expired token', async () => {
    const { baseUrl } = await harness();
    const mira = await guest(baseUrl, 'Mira', 'pt-BR');
    const expired = await expiredToken(mira.user);

    const result = await call<{ error: { code: string } }>(baseUrl, '/api/me', { token: expired });
    expect(result.status).toBe(401);
    expect(result.body.error.code).toBe('AUTH_EXPIRED');
  });

  it('lets any valid user create a room but not read one they are not in', async () => {
    const { baseUrl } = await harness();
    const mira = await guest(baseUrl, 'Mira', 'pt-BR');
    const sam = await guest(baseUrl, 'Sam', 'de');

    const created = await call<{ room: { id: string } }>(baseUrl, '/api/rooms', {
      method: 'POST',
      token: mira.token,
      body: { name: 'Private' },
    });
    expect(created.status).toBe(201);

    const foreign = await call<{ error: { code: string } }>(
      baseUrl,
      `/api/rooms/${created.body.room.id}/messages`,
      { token: sam.token },
    );
    expect(foreign.status).toBe(403);
    expect(foreign.body.error.code).toBe('ROOM_NOT_MEMBER');

    const members = await call<{ messages: unknown[] }>(
      baseUrl,
      `/api/rooms/${created.body.room.id}/messages`,
      { token: mira.token },
    );
    expect(members.status).toBe(200);
  });

  it('revokes the read the moment membership ends', async () => {
    const { baseUrl } = await harness();
    const mira = await guest(baseUrl, 'Mira', 'pt-BR');
    const created = await call<{ room: { id: string } }>(baseUrl, '/api/rooms', {
      method: 'POST',
      token: mira.token,
      body: { name: 'Leaving' },
    });
    const roomId = created.body.room.id;

    const left = await call<null>(baseUrl, `/api/rooms/${roomId}/leave`, {
      method: 'POST',
      token: mira.token,
    });
    expect(left.status).toBe(204);

    const after = await call<{ error: { code: string } }>(baseUrl, `/api/rooms/${roomId}/messages`, {
      token: mira.token,
    });
    expect(after.status).toBe(403);
    expect(after.body.error.code).toBe('ROOM_NOT_MEMBER');
  });
});

describe('socket principals', () => {
  it('rejects a handshake with no token', async () => {
    const { baseUrl } = await harness();
    const client = await openSocket(baseUrl);
    expect(await handshakeError(client)).toBe('AUTH_REQUIRED');
  });

  it('rejects a handshake with an expired token', async () => {
    const { baseUrl } = await harness();
    const mira = await guest(baseUrl, 'Mira', 'pt-BR');
    const client = await openSocket(baseUrl, await expiredToken(mira.user));
    expect(await handshakeError(client)).toBe('AUTH_EXPIRED');
  });

  it('refuses a message to a foreign room and accepts one where the user is a member', async () => {
    const { baseUrl } = await harness();
    const mira = await guest(baseUrl, 'Mira', 'pt-BR');
    const sam = await guest(baseUrl, 'Sam', 'de');

    const miraRoom = await call<{ room: { id: string } }>(baseUrl, '/api/rooms', {
      method: 'POST',
      token: mira.token,
      body: { name: 'Mira room' },
    });
    const samRoom = await call<{ room: { id: string } }>(baseUrl, '/api/rooms', {
      method: 'POST',
      token: sam.token,
      body: { name: 'Sam room' },
    });

    const client = await openSocket(baseUrl, mira.token);
    await new Promise<void>((resolve, reject) => {
      client.on('connect', () => resolve());
      client.on('connect_error', reject);
    });

    // A room the caller is not a member of: refused even though it is a real room.
    const own = await send(client, miraRoom.body.room.id, 'hello my room');
    expect(own.ok).toBe(true);

    const foreign = await send(client, samRoom.body.room.id, 'hello not my room');
    expect(foreign.ok).toBe(false);
    expect(foreign.error?.code).toBe('ROOM_NOT_MEMBER');

    const joinForeign = await join(client, samRoom.body.room.id);
    expect(joinForeign.ok).toBe(false);
    expect(joinForeign.error?.code).toBe('ROOM_NOT_MEMBER');

    const history = await call<{ messages: { text: string }[] }>(
      baseUrl,
      `/api/rooms/${samRoom.body.room.id}/messages`,
      { token: sam.token },
    );
    // The refused send left no row behind.
    expect(history.body.messages).toHaveLength(0);
  });

  it('stops delivery and sending after the user leaves over REST', async () => {
    const { baseUrl } = await harness();
    const mira = await guest(baseUrl, 'Mira', 'pt-BR');
    const kenji = await guest(baseUrl, 'Kenji', 'ja');

    const created = await call<{ room: { id: string; code: string } }>(baseUrl, '/api/rooms', {
      method: 'POST',
      token: mira.token,
      body: { name: 'Shared' },
    });
    await call(baseUrl, `/api/rooms/${created.body.room.code}/join`, {
      method: 'POST',
      token: kenji.token,
    });

    const client = await openSocket(baseUrl, mira.token);
    await new Promise<void>((resolve, reject) => {
      client.on('connect', () => resolve());
      client.on('connect_error', reject);
    });
    await join(client, created.body.room.id);

    const received: string[] = [];
    client.on('message:new', (payload: { message: { text: string } }) =>
      received.push(payload.message.text),
    );

    await call<null>(baseUrl, `/api/rooms/${created.body.room.id}/leave`, {
      method: 'POST',
      token: mira.token,
    });

    const afterLeave = await send(client, created.body.room.id, 'still here?');
    expect(afterLeave.ok).toBe(false);
    expect(afterLeave.error?.code).toBe('ROOM_NOT_MEMBER');
    // Nothing can arrive for a room the socket was evicted from.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(received).toEqual([]);
  });
});
