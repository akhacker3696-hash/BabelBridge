/**
 * Socket contract tests (docs/08 §1: "socket.io-client against a real server").
 *
 * This is the Phase 1 exit gate in executable form: two clients, ten messages, identical
 * order after reload, one broadcast for a retried `clientId`, and no entry for a
 * non-member.
 */

import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SignJWT } from 'jose';
import type {
  Ack,
  GuestSessionDto,
  MessageDto,
  RoomJoinResultDto,
  SendMessageResultDto,
  ServerToClientEvents,
  ClientToServerEvents,
  TranslationDto,
  DeleteMessageResultDto,
  EditMessageResultDto,
} from '@babelbridge/shared';
import { io as connect, type Socket } from 'socket.io-client';
import { createTokenService } from '../src/auth/tokens.js';
import { createMemoryUsageCounter } from '../src/budget/counter.js';
import { createBudgetService } from '../src/budget/service.js';
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/http/app.js';
import { createLogger } from '../src/logger.js';
import { createRoomEvictionHub, type RoomEvictionHub } from '../src/realtime/eviction.js';
import { attachRealtime, type RealtimeHandle } from '../src/realtime/server.js';
import { createFakeProvider } from '../src/providers/index.js';
import { createMessageService } from '../src/services/messages.js';
import { createMessageTranslationService } from '../src/services/message-translation.js';
import { createRoomService } from '../src/services/rooms.js';
import { createGlossaryService } from '../src/services/glossary.js';
import { createUserService } from '../src/services/users.js';
import { createMemoryTranslationCache } from '../src/translation/cache.js';
import { createTranslationService } from '../src/translation/service.js';
import {
  createMemoryIdempotency,
  createMemorySequence,
  createMemoryStore,
} from '../src/store/memory.js';
import { generousLimiter } from './support/generous-limits.js';

type Client = Socket<ServerToClientEvents, ClientToServerEvents>;

const logger = createLogger({ level: 'error', sink: () => undefined });
const config = loadConfig({
  DATABASE_URL: 'postgresql://babel:babel@localhost:5432/babelbridge',
  REDIS_URL: 'redis://localhost:6379/0',
  JWT_SECRET: 'local-dev-only-3f9c1a7e5b2d8c4f6a0e9b7d5c3a1f8e',
  STORE: 'memory',
} as NodeJS.ProcessEnv);

const sockets: Client[] = [];
let server: Server;
let realtime: RealtimeHandle;
/** Shared by the REST app and the socket layer, exactly as in `src/index.ts`. */
let eviction: RoomEvictionHub;
let baseUrl = '';

beforeAll(async () => {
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

  eviction = createRoomEvictionHub();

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
    messages,
    eviction,
    rateLimiter: generousLimiter(),
  });

  server = createServer(app);
  realtime = await attachRealtime({
    httpServer: server,
    config,
    logger,
    tokens,
    rooms: createRoomService({ store }),
    messages,
    translation,
    messageTranslation: createMessageTranslationService({ store, translation, messages }),
    eviction,
    rateLimiter: generousLimiter(),
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('expected an IP listener');
  baseUrl = `http://127.0.0.1:${(address as AddressInfo).port}`;
});

afterAll(async () => {
  for (const socket of sockets) socket.disconnect();
  await realtime.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function post<T>(path: string, body: unknown, token?: string): Promise<T> {
  const response = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify(body),
  });
  expect(response.ok).toBe(true);
  return (await response.json()) as T;
}

async function guest(displayName: string, language: string): Promise<GuestSessionDto> {
  return post<GuestSessionDto>('/api/auth/guest', { displayName, language });
}

/**
 * `io()` is not generic in socket.io-client v4; the event map lives on the `Socket`
 * type. One documented assertion here keeps the rest of the file fully typed.
 */
function openClient(auth: Record<string, unknown>): Client {
  const socket = connect(baseUrl, {
    path: '/socket.io',
    transports: ['websocket'],
    auth,
    forceNew: true,
    reconnection: false,
  }) as Client;
  sockets.push(socket);
  return socket;
}

async function openSocket(token: string): Promise<Client> {
  const socket = openClient({ token });

  await new Promise<void>((resolve, reject) => {
    socket.once('connect', () => resolve());
    socket.once('connect_error', (error: Error) => reject(error));
  });
  return socket;
}

async function join(socket: Client, roomId: string, sinceSeq: number | null): Promise<RoomJoinResultDto> {
  const ack = await new Promise<Ack<RoomJoinResultDto>>((resolve) => {
    socket.emit('room:join', { roomId, sinceSeq }, resolve);
  });
  if (!ack.ok) throw new Error(`room:join failed: ${ack.error.code}`);
  return ack.data;
}

async function send(
  socket: Client,
  roomId: string,
  text: string,
  clientId = randomUUID(),
): Promise<Ack<SendMessageResultDto>> {
  return new Promise<Ack<SendMessageResultDto>>((resolve) => {
    socket.emit('message:send', { clientId, roomId, text }, resolve);
  });
}

describe('socket handshake', () => {
  it('rejects a missing token with AUTH_REQUIRED', async () => {
    const socket = openClient({});

    const error = await new Promise<Error & { data?: { code?: string } }>((resolve) => {
      socket.once('connect_error', resolve);
    });
    expect(error.data?.code).toBe('AUTH_REQUIRED');
  });

  /** T-AUTH-02 */
  it('rejects an expired token with AUTH_EXPIRED', async () => {
    const row = await guest('Mira', 'pt-BR');
    const past = Math.floor(Date.now() / 1000) - 60;
    const expired = await new SignJWT({ name: 'Mira', lang: 'pt-BR', isGuest: true })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(row.user.id)
      .setIssuer('babelbridge')
      .setAudience('babelbridge-app')
      .setIssuedAt(past - 60)
      .setExpirationTime(past)
      .sign(new TextEncoder().encode(config.jwtSecret));

    const socket = openClient({ token: expired });

    const error = await new Promise<Error & { data?: { code?: string } }>((resolve) => {
      socket.once('connect_error', resolve);
    });
    expect(error.data?.code).toBe('AUTH_EXPIRED');
  });
});

describe('transport guards', () => {
  it('drops the connection on a frame over 32 KB without running a handler', async () => {
    const mira = await guest('Mira', 'pt-BR');
    const socket = openClient({ token: mira.token });
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', () => resolve());
      socket.once('connect_error', (error: Error) => reject(error));
    });

    // If the frame reached a handler, the schema would answer with a VALIDATION_ERROR ack.
    // The transport cap (maxHttpBufferSize: 32 * 1024) closes the socket before that.
    const outcome = await new Promise<'disconnected' | 'acked'>((resolve) => {
      const guard = setTimeout(() => resolve('acked'), 2_000);
      socket.once('disconnect', () => {
        clearTimeout(guard);
        resolve('disconnected');
      });
      socket.emit(
        'message:send',
        {
          clientId: randomUUID(),
          roomId: '00000000-0000-4000-8000-000000000000',
          text: 'a'.repeat(40_000),
        },
        () => {
          clearTimeout(guard);
          resolve('acked');
        },
      );
    });

    expect(outcome).toBe('disconnected');
  });

  it('rejects a socket handshake from a foreign Origin', async () => {
    const mira = await guest('Mira', 'pt-BR');
    const socket = connect(baseUrl, {
      path: '/socket.io',
      transports: ['websocket'],
      auth: { token: mira.token },
      extraHeaders: { origin: 'https://evil.example' },
      forceNew: true,
      reconnection: false,
    }) as Client;
    sockets.push(socket);

    const outcome = await new Promise<string>((resolve) => {
      socket.once('connect', () => resolve('connected'));
      socket.once('connect_error', (error: Error & { data?: { code?: string } }) =>
        resolve(error.data?.code ?? error.message),
      );
    });

    expect(outcome).not.toBe('connected');
  });
});

describe('room:join', () => {
  it('returns the room, the members and the last 50 messages', async () => {
    const mira = await guest('Mira', 'pt-BR');
    const kenji = await guest('Kenji', 'ja');
    const created = await post<{ room: { id: string; code: string } }>(
      '/api/rooms',
      { name: 'Design sync' },
      mira.token,
    );
    await post(`/api/rooms/${created.room.code}/join`, {}, kenji.token);

    const a = await openSocket(mira.token);
    const joined = await join(a, created.room.id, null);

    expect(joined.room.name).toBe('Design sync');
    expect(joined.members.map((member) => member.displayName).sort()).toEqual(['Kenji', 'Mira']);
    expect(joined.messages).toEqual([]);
    expect(joined.lastSeq).toBe(0);
  });

  it('refuses a non-member without adding the socket to the room', async () => {
    const mira = await guest('Mira', 'pt-BR');
    const sam = await guest('Sam', 'de');
    const created = await post<{ room: { id: string } }>(
      '/api/rooms',
      { name: 'Private' },
      mira.token,
    );

    const samSocket = await openSocket(sam.token);
    const ack = await new Promise<Ack<RoomJoinResultDto>>((resolve) => {
      samSocket.emit('room:join', { roomId: created.room.id, sinceSeq: null }, resolve);
    });

    expect(ack.ok).toBe(false);
    if (!ack.ok) expect(ack.error.code).toBe('ROOM_NOT_MEMBER');
  });

  it('rejects a payload carrying a userId (T-SEC-01)', async () => {
    const mira = await guest('Mira', 'pt-BR');
    const created = await post<{ room: { id: string } }>('/api/rooms', { name: 'R' }, mira.token);
    const socket = await openSocket(mira.token);

    const ack = await new Promise<Ack<RoomJoinResultDto>>((resolve) => {
      socket.emit(
        'room:join',
        { roomId: created.room.id, sinceSeq: null, userId: 'someone-else' },
        resolve,
      );
    });

    expect(ack.ok).toBe(false);
    if (!ack.ok) expect(ack.error.code).toBe('VALIDATION_ERROR');
  });
});

describe('message:send', () => {
  it('delivers ten messages to both clients in seq order', async () => {
    const mira = await guest('Mira', 'pt-BR');
    const kenji = await guest('Kenji', 'ja');
    const created = await post<{ room: { id: string; code: string } }>(
      '/api/rooms',
      { name: 'Design sync' },
      mira.token,
    );
    await post(`/api/rooms/${created.room.code}/join`, {}, kenji.token);

    const a = await openSocket(mira.token);
    const b = await openSocket(kenji.token);
    await join(a, created.room.id, null);
    await join(b, created.room.id, null);

    const received: MessageDto[] = [];
    b.on('message:new', (payload) => received.push(payload.message));

    const texts = Array.from({ length: 10 }, (_, index) => `message ${index + 1}`);
    for (const text of texts) {
      const ack = await send(a, created.room.id, text);
      expect(ack.ok).toBe(true);
    }

    await new Promise((resolve) => setTimeout(resolve, 150));

    expect(received.map((message) => message.text)).toEqual(texts);
    expect(received.map((message) => message.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

    // Reload: the same order comes back from history, not from the socket buffer.
    const reloaded = await join(b, created.room.id, null);
    expect(reloaded.messages.map((message) => message.text)).toEqual(texts);
    expect(reloaded.lastSeq).toBe(10);
  });

  /** T-MSG-02 */
  it('broadcasts once for a retried clientId and acks duplicate:true', async () => {
    const mira = await guest('Mira', 'pt-BR');
    const kenji = await guest('Kenji', 'ja');
    const created = await post<{ room: { id: string; code: string } }>(
      '/api/rooms',
      { name: 'Design sync' },
      mira.token,
    );
    await post(`/api/rooms/${created.room.code}/join`, {}, kenji.token);

    const a = await openSocket(mira.token);
    const b = await openSocket(kenji.token);
    await join(a, created.room.id, null);
    await join(b, created.room.id, null);

    const broadcasts: MessageDto[] = [];
    b.on('message:new', (payload) => broadcasts.push(payload.message));

    const clientId = randomUUID();
    const first = await send(a, created.room.id, 'Bom dia', clientId);
    const second = await send(a, created.room.id, 'Bom dia', clientId);

    await new Promise((resolve) => setTimeout(resolve, 150));

    expect(first.ok && first.data.duplicate).toBe(false);
    expect(second.ok && second.data.duplicate).toBe(true);
    if (first.ok && second.ok) expect(second.data.messageId).toBe(first.data.messageId);
    expect(broadcasts).toHaveLength(1);

    const history = await join(b, created.room.id, null);
    expect(history.messages).toHaveLength(1);
  });

  it('does not echo message:new to the socket that sent it', async () => {
    const mira = await guest('Mira', 'pt-BR');
    const created = await post<{ room: { id: string } }>('/api/rooms', { name: 'Solo' }, mira.token);
    const a = await openSocket(mira.token);
    await join(a, created.room.id, null);

    let echoes = 0;
    a.on('message:new', () => {
      echoes += 1;
    });

    await send(a, created.room.id, 'hello');
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(echoes).toBe(0);
  });

  it('acks MESSAGE_TOO_LONG-shaped failures as VALIDATION_ERROR', async () => {
    const mira = await guest('Mira', 'pt-BR');
    const created = await post<{ room: { id: string } }>('/api/rooms', { name: 'R' }, mira.token);
    const a = await openSocket(mira.token);
    await join(a, created.room.id, null);

    const ack = await send(a, created.room.id, 'x'.repeat(2001));
    expect(ack.ok).toBe(false);
    if (!ack.ok) {
      expect(ack.error.code).toBe('VALIDATION_ERROR');
      expect(ack.error.details).toHaveProperty('issues');
    }
  });

  it('refuses a non-member sending', async () => {
    const mira = await guest('Mira', 'pt-BR');
    const sam = await guest('Sam', 'de');
    const created = await post<{ room: { id: string } }>('/api/rooms', { name: 'R' }, mira.token);
    const samSocket = await openSocket(sam.token);

    const ack = await send(samSocket, created.room.id, 'let me in');
    expect(ack.ok).toBe(false);
    if (!ack.ok) expect(ack.error.code).toBe('ROOM_NOT_MEMBER');
  });
});

describe('translation fan-out', () => {
  it('emits message:translated after the ack, in the reader language only', async () => {
    const mira = await guest('Mira', 'pt-BR');
    const kenji = await guest('Kenji', 'ja');
    const created = await post<{ room: { id: string; code: string } }>(
      '/api/rooms',
      { name: 'Design sync' },
      mira.token,
    );
    await post(`/api/rooms/${created.room.code}/join`, {}, kenji.token);

    const a = await openSocket(mira.token);
    const b = await openSocket(kenji.token);
    await join(a, created.room.id, null);
    await join(b, created.room.id, null);

    const timeline: string[] = [];
    const translated = new Promise<{ translations: Record<string, TranslationDto> }>((resolve) => {
      b.once('message:translated', resolve);
    });
    b.on('message:new', () => timeline.push('new'));

    // Unique text: earlier cases in this file share one cache, and a fresh sentence is
    // what makes "translated" (not "cached") the honest expectation here.
    const text = 'Boa tarde, Kenji';
    const ack = await send(a, created.room.id, text);
    expect(ack.ok).toBe(true);
    timeline.push('ack');

    const payload = await translated;
    timeline.push('translated');

    // The ack is not blocked on translation; the translation follows the message.
    expect(timeline).toEqual(['ack', 'new', 'translated']);
    expect(Object.keys(payload.translations)).toEqual(['ja']);
    expect(payload.translations.ja?.text).toBe(`[ja] ${text}`);
    expect(payload.translations.ja?.status).toBe('translated');

    // Reload: the reader's history carries the translation, the author's does not.
    const forKenji = await join(b, created.room.id, null);
    expect(forKenji.messages[0]?.translations.ja?.text).toBe(`[ja] ${text}`);
    expect(forKenji.messages[0]?.text).toBe(text);

    const forMira = await join(a, created.room.id, null);
    expect(forMira.messages[0]?.translations).toEqual({});
  });
});

describe('reconnect backfill', () => {
  it('returns exactly the messages missed while offline, once, in order', async () => {
    const mira = await guest('Mira', 'pt-BR');
    const kenji = await guest('Kenji', 'ja');
    const created = await post<{ room: { id: string; code: string } }>(
      '/api/rooms',
      { name: 'Design sync' },
      mira.token,
    );
    await post(`/api/rooms/${created.room.code}/join`, {}, kenji.token);

    const a = await openSocket(mira.token);
    let b = await openSocket(kenji.token);
    const first = await join(a, created.room.id, null);
    await join(b, created.room.id, null);

    const firstAck = await send(a, created.room.id, 'before disconnect');
    expect(firstAck.ok).toBe(true);
    const cursor = firstAck.ok ? firstAck.data.seq : first.lastSeq;

    // Kenji's tab dies and three messages are sent while it is gone.
    b.disconnect();
    for (const text of ['missed 1', 'missed 2', 'missed 3']) await send(a, created.room.id, text);

    b = await openSocket(kenji.token);
    const backfilled = await join(b, created.room.id, cursor);

    expect(backfilled.messages.map((message) => message.text)).toEqual([
      'missed 1',
      'missed 2',
      'missed 3',
    ]);
    const ids = new Set(backfilled.messages.map((message) => message.id));
    expect(ids.size).toBe(3);
    expect(backfilled.lastSeq).toBe(4);
  });
});

describe('presence and typing', () => {
  it('sends a presence snapshot with the joiner online', async () => {
    const mira = await guest('Mira', 'pt-BR');
    const kenji = await guest('Kenji', 'ja');
    const created = await post<{ room: { id: string; code: string } }>(
      '/api/rooms',
      { name: 'Design sync' },
      mira.token,
    );
    await post(`/api/rooms/${created.room.code}/join`, {}, kenji.token);

    const a = await openSocket(mira.token);
    const b = await openSocket(kenji.token);
    await join(a, created.room.id, null);

    const firstSnapshot = new Promise<{ members: { userId: string; online: boolean }[] }>(
      (resolve) => {
        a.once('presence:update', resolve);
      },
    );
    await join(b, created.room.id, null);

    const snapshot = await firstSnapshot;
    expect(snapshot.members).toHaveLength(2);
    expect(snapshot.members.every((member) => member.online)).toBe(true);
  });

  /** FR-32, and never echoed to the typist (docs/06 §3.4). */
  it('broadcasts typing to the other client and not to the typist', async () => {
    const mira = await guest('Mira', 'pt-BR');
    const kenji = await guest('Kenji', 'ja');
    const created = await post<{ room: { id: string; code: string } }>(
      '/api/rooms',
      { name: 'Typing' },
      mira.token,
    );
    await post(`/api/rooms/${created.room.code}/join`, {}, kenji.token);

    const a = await openSocket(mira.token);
    const b = await openSocket(kenji.token);
    await join(a, created.room.id, null);
    await join(b, created.room.id, null);

    const seenByMira: { userId: string; isTyping: boolean }[] = [];
    let seenByKenji = 0;
    a.on('typing:update', (payload) => seenByMira.push(payload));
    // `typing:update` is never echoed to the typist (docs/06 §3.4).
    b.on('typing:update', () => {
      seenByKenji += 1;
    });

    await new Promise<void>((resolve) => {
      b.emit('typing:start', { roomId: created.room.id }, () => resolve());
    });
    // Wait for the broadcast to reach Mira, then assert Kenji's socket never got one.
    await new Promise((resolve) => setTimeout(resolve, 150));

    expect(seenByMira).toEqual([
      expect.objectContaining({ userId: kenji.user.id, isTyping: true }),
    ]);
    expect(seenByKenji).toBe(0);
  });

  it('clears the typing indicator when the typist disconnects', async () => {
    const mira = await guest('Mira', 'pt-BR');
    const kenji = await guest('Kenji', 'ja');
    const created = await post<{ room: { id: string; code: string } }>(
      '/api/rooms',
      { name: 'Typing' },
      mira.token,
    );
    await post(`/api/rooms/${created.room.code}/join`, {}, kenji.token);

    const a = await openSocket(mira.token);
    const b = await openSocket(kenji.token);
    await join(a, created.room.id, null);
    await join(b, created.room.id, null);

    const received: { isTyping: boolean }[] = [];
    a.on('typing:update', (payload) => received.push(payload));

    await new Promise<void>((resolve) => {
      b.emit('typing:start', { roomId: created.room.id }, () => resolve());
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    b.disconnect();
    await new Promise((resolve) => setTimeout(resolve, 150));

    expect(received.map((entry) => entry.isTyping)).toEqual([true, false]);
  });

  it('acks a heartbeat with the presence TTL', async () => {
    const mira = await guest('Mira', 'pt-BR');
    const created = await post<{ room: { id: string } }>('/api/rooms', { name: 'Solo' }, mira.token);
    const a = await openSocket(mira.token);
    await join(a, created.room.id, null);

    const ack = await new Promise<Ack<{ ttlSec: number }>>((resolve) => {
      a.emit('presence:heartbeat', { roomId: created.room.id }, resolve);
    });

    expect(ack.ok).toBe(true);
    if (ack.ok) expect(ack.data.ttlSec).toBe(30);
  });
});

describe('on-demand translation', () => {
  it('translates one stored message for a member', async () => {
    const mira = await guest('Mira', 'pt-BR');
    const kenji = await guest('Kenji', 'ja');
    const created = await post<{ room: { id: string; code: string } }>(
      '/api/rooms',
      { name: 'Design sync' },
      mira.token,
    );
    await post(`/api/rooms/${created.room.code}/join`, {}, kenji.token);

    const a = await openSocket(mira.token);
    const b = await openSocket(kenji.token);
    await join(a, created.room.id, null);
    await join(b, created.room.id, null);

    const text = 'Este é o original';
    const sent = await send(a, created.room.id, text);
    if (!sent.ok) throw new Error('send failed');

    // `de` is not a member's language, so fan-out did not pre-translate it: this is the
    // per-message path (FR-20) doing real work, not reading a cache entry.
    const ack = await new Promise<Ack<{ text: string; status: string; targetLang: string }>>(
      (resolve) => {
        a.emit('message:translate', { messageId: sent.data.messageId, targetLang: 'de' }, resolve);
      },
    );

    expect(ack.ok).toBe(true);
    if (ack.ok) {
      expect(ack.data.targetLang).toBe('de');
      expect(ack.data.text).toBe(`[de] ${text}`);
      expect(ack.data.status).toBe('translated');
    }

    // The original is immutable (G4).
    const reloaded = await join(b, created.room.id, null);
    expect(reloaded.messages[0]?.text).toBe(text);
  });

  it('refuses a non-member asking for another room\u2019s message', async () => {
    const mira = await guest('Mira', 'pt-BR');
    const sam = await guest('Sam', 'de');
    const created = await post<{ room: { id: string } }>('/api/rooms', { name: 'Private' }, mira.token);

    const a = await openSocket(mira.token);
    await join(a, created.room.id, null);
    const sent = await send(a, created.room.id, 'segredo');
    if (!sent.ok) throw new Error('send failed');

    const samSocket = await openSocket(sam.token);
    const ack = await new Promise<Ack<unknown>>((resolve) => {
      samSocket.emit(
        'message:translate',
        { messageId: sent.data.messageId, targetLang: 'de' },
        resolve,
      );
    });

    expect(ack.ok).toBe(false);
    if (!ack.ok) expect(ack.error.code).toBe('ROOM_NOT_MEMBER');
  });
});

describe('leaving a room', () => {
  /**
   * FR-08: leaving removes membership **and** stops delivery. A socket left inside the
   * Socket.IO room is a leak: the tab keeps rendering a room it can no longer read.
   */
  it('stops message, presence and typing events for a member who left over REST', async () => {
    const mira = await guest('Mira', 'pt-BR');
    const kenji = await guest('Kenji', 'ja');
    const created = await post<{ room: { id: string; code: string } }>(
      '/api/rooms',
      { name: 'Design sync' },
      mira.token,
    );
    await post(`/api/rooms/${created.room.code}/join`, {}, kenji.token);

    const a = await openSocket(mira.token);
    const b = await openSocket(kenji.token);
    await join(a, created.room.id, null);
    await join(b, created.room.id, null);

    // Sanity check: before leaving, this socket is a normal room member.
    const beforeLeave: MessageDto[] = [];
    b.on('message:new', (payload) => beforeLeave.push(payload.message));
    await send(a, created.room.id, 'before leaving');
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(beforeLeave.map((message) => message.text)).toEqual(['before leaving']);

    // Registered before the leave: the eviction itself emits a snapshot to the stayers.
    const stayedPresence: { members: { userId: string; online: boolean }[] }[] = [];
    a.on('presence:update', (payload) => stayedPresence.push(payload));

    const left = await fetch(`${baseUrl}/api/rooms/${created.room.id}/leave`, {
      method: 'POST',
      headers: { authorization: `Bearer ${kenji.token}` },
    });
    expect(left.status).toBe(204);

    /** Anything arriving after this point is the bug under test. */
    const afterLeave: string[] = [];
    b.on('message:new', () => afterLeave.push('message:new'));
    b.on('presence:update', () => afterLeave.push('presence:update'));
    b.on('typing:update', () => afterLeave.push('typing:update'));
    b.on('message:translated', () => afterLeave.push('message:translated'));

    // The member who stayed keeps using the room: sends, then types.
    await send(a, created.room.id, 'after leaving');
    await new Promise<void>((resolve) => {
      a.emit('typing:start', { roomId: created.room.id }, () => resolve());
    });
    await new Promise((resolve) => setTimeout(resolve, 250));

    expect(afterLeave).toEqual([]);

    // The people who stayed did get a fresh snapshot, and the leaver is not in it at all.
    const latest = stayedPresence.at(-1);
    expect(latest).toBeDefined();
    expect(latest?.members.map((member) => member.userId)).toEqual([mira.user.id]);
    expect(latest?.members[0]?.online).toBe(true);

    // And the room's history is still intact for the member who stayed.
    const forMira = await join(a, created.room.id, null);
    expect(forMira.messages.map((message) => message.text)).toEqual([
      'before leaving',
      'after leaving',
    ]);
  });
});

describe('message:delete', () => {
  it('removes the bubble for the others, keeps the seq gap, and refuses a non-author', async () => {
    const mira = await guest('Mira', 'pt-BR');
    const kenji = await guest('Kenji', 'ja');
    const created = await post<{ room: { id: string; code: string } }>(
      '/api/rooms',
      { name: 'Delete room' },
      mira.token,
    );
    await post(`/api/rooms/${created.room.code}/join`, {}, kenji.token);

    const a = await openSocket(mira.token);
    const b = await openSocket(kenji.token);
    await join(a, created.room.id, null);
    await join(b, created.room.id, null);

    const sent = await send(a, created.room.id, 'Bom dia');
    if (!sent.ok) throw new Error(`send failed: ${sent.error.code}`);

    // The other member hears about it before anything else happens.
    const heard = new Promise<{ messageId: string; roomId: string; seq: number }>((resolve) => {
      b.once('message:deleted', resolve);
    });
    const ack = await new Promise<Ack<DeleteMessageResultDto>>((resolve) => {
      a.emit(
        'message:delete',
        { roomId: created.room.id, messageId: sent.data.messageId },
        resolve,
      );
    });

    expect(ack.ok).toBe(true);
    expect(await heard).toEqual({
      messageId: sent.data.messageId,
      roomId: created.room.id,
      seq: sent.data.seq,
    });

    // A message after the gap keeps its own seq: 2, never the freed 1.
    const second = await send(a, created.room.id, 'Second');
    if (!second.ok) throw new Error(`send failed: ${second.error.code}`);
    expect(second.data.seq).toBe(sent.data.seq + 1);

    // A rejoin replays no deleted row.
    const fresh = await openSocket(mira.token);
    const rejoined = await join(fresh, created.room.id, null);
    expect(rejoined.messages.map((message) => message.id)).toEqual([second.data.messageId]);
    expect(rejoined.messages.map((message) => message.seq)).toEqual([second.data.seq]);
    expect(rejoined.lastSeq).toBe(second.data.seq);

    // Kenji is a member, but not the author.
    const denied = await new Promise<Ack<DeleteMessageResultDto>>((resolve) => {
      b.emit(
        'message:delete',
        { roomId: created.room.id, messageId: second.data.messageId },
        resolve,
      );
    });
    expect(denied.ok).toBe(false);
    if (denied.ok) throw new Error('expected a refusal');
    expect(denied.error.code).toBe('FORBIDDEN');
  });
});

describe('message:edit', () => {
  it('replaces the text for the other member and translates the new text again', async () => {
    const mira = await guest('Mira', 'pt-BR');
    const kenji = await guest('Kenji', 'ja');
    const created = await post<{ room: { id: string; code: string } }>(
      '/api/rooms',
      { name: 'Edit room' },
      mira.token,
    );
    await post(`/api/rooms/${created.room.code}/join`, {}, kenji.token);

    const a = await openSocket(mira.token);
    const b = await openSocket(kenji.token);
    await join(a, created.room.id, null);
    await join(b, created.room.id, null);

    const sent = await send(a, created.room.id, 'first text');
    if (!sent.ok) throw new Error(`send failed: ${sent.error.code}`);
    // Let the initial fan-out finish so the next translated event is the edit's.
    await new Promise((resolve) => setTimeout(resolve, 200));

    const heard = new Promise<{ message: MessageDto }>((resolve) => {
      b.once('message:edited', resolve);
    });
    const retranslated = new Promise<Record<string, TranslationDto>>((resolve) => {
      b.on('message:translated', (payload) => {
        if (payload.messageId === sent.data.messageId) resolve(payload.translations);
      });
    });

    const ack = await new Promise<Ack<EditMessageResultDto>>((resolve) => {
      a.emit(
        'message:edit',
        { roomId: created.room.id, messageId: sent.data.messageId, text: 'second text' },
        resolve,
      );
    });
    expect(ack.ok).toBe(true);
    if (!ack.ok) throw new Error(`edit failed: ${ack.error.code}`);
    expect(ack.data.message.text).toBe('second text');
    expect(ack.data.message.seq).toBe(sent.data.seq);
    expect(ack.data.message.editedAt).not.toBeNull();
    expect(ack.data.message.translations).toEqual({});

    const event = await heard;
    expect(event.message.text).toBe('second text');
    expect(event.message.editedAt).not.toBeNull();

    // The old Japanese translation is gone, so a fresh one is produced for the new text.
    const translations = await retranslated;
    expect(translations.ja).toBeDefined();

    const denied = await new Promise<Ack<EditMessageResultDto>>((resolve) => {
      b.emit(
        'message:edit',
        { roomId: created.room.id, messageId: sent.data.messageId, text: 'not mine' },
        resolve,
      );
    });
    expect(denied.ok).toBe(false);
    if (denied.ok) throw new Error('expected a refusal');
    expect(denied.error.code).toBe('FORBIDDEN');
  });

  it('retranslates from the message source language after the author changes profile language', async () => {
    const mira = await guest('Mira', 'pt-BR');
    const kenji = await guest('Kenji', 'ja');
    const created = await post<{ room: { id: string; code: string } }>(
      '/api/rooms',
      { name: 'Edit language room' },
      mira.token,
    );
    await post(`/api/rooms/${created.room.code}/join`, {}, kenji.token);

    const a = await openSocket(mira.token);
    const b = await openSocket(kenji.token);
    await join(a, created.room.id, null);
    await join(b, created.room.id, null);

    const sent = await send(a, created.room.id, 'first text');
    if (!sent.ok) throw new Error(`send failed: ${sent.error.code}`);
    // Let the initial fan-out finish so the next translated event is the edit's.
    await new Promise((resolve) => setTimeout(resolve, 200));

    // A token issued after a profile-language change: the editor is still Mira, but the
    // session now claims Japanese. The message itself was sent in Portuguese.
    const issuedAt = Math.floor(Date.now() / 1000);
    const changedToken = await new SignJWT({ name: 'Mira', lang: 'ja', isGuest: true })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(mira.user.id)
      .setIssuer('babelbridge')
      .setAudience('babelbridge-app')
      .setIssuedAt(issuedAt)
      .setExpirationTime(issuedAt + 3600)
      .sign(new TextEncoder().encode(config.jwtSecret));
    const editor = await openSocket(changedToken);
    await join(editor, created.room.id, null);

    const retranslated = new Promise<Record<string, TranslationDto>>((resolve) => {
      b.on('message:translated', (payload) => {
        if (payload.messageId === sent.data.messageId) resolve(payload.translations);
      });
    });

    const ack = await new Promise<Ack<EditMessageResultDto>>((resolve) => {
      editor.emit(
        'message:edit',
        { roomId: created.room.id, messageId: sent.data.messageId, text: 'second text' },
        resolve,
      );
    });
    expect(ack.ok).toBe(true);

    // If the editor's Japanese were the source, Kenji's `ja` would be skipped as the same
    // language; the Portuguese source language gives him a fresh translation.
    const translations = await retranslated;
    expect(translations.ja?.text).toBe('[ja] second text');
  });
});
