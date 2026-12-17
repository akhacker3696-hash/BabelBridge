/**
 * Phase 6.7 — read state (docs/06 §3.3 `room:read`).
 *
 * The marker is per member, monotonic and clamped to the room's newest `seq`. These
 * tests drive a real socket server, because the contract is what the client sees.
 */

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ReadRoomSchema,
  type Ack,
  type ClientToServerEvents,
  type GuestSessionDto,
  type MeDto,
  type RoomJoinResultDto,
  type RoomMembersDto,
  type RoomSummaryDto,
  type SendMessageResultDto,
  type ServerToClientEvents,
} from '@babelbridge/shared';
import { io as connect, type Socket } from 'socket.io-client';
import { createTokenService } from '../src/auth/tokens.js';
import { createMemoryUsageCounter } from '../src/budget/counter.js';
import { createBudgetService } from '../src/budget/service.js';
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/http/app.js';
import { createLogger } from '../src/logger.js';
import { createRoomEvictionHub } from '../src/realtime/eviction.js';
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

const ROOM_ID = '2a7d4b31-0c9e-4f2a-8b6d-3c5e7a9b1d2f';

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
  const rooms = createRoomService({ store });
  const eviction = createRoomEvictionHub();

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
    rateLimiter: generousLimiter(),
  });

  server = createServer(app);
  realtime = await attachRealtime({
    httpServer: server,
    config,
    logger,
    tokens,
    rooms,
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

async function openSocket(token: string): Promise<Client> {
  const socket = connect(baseUrl, {
    path: '/socket.io',
    transports: ['websocket'],
    auth: { token },
    forceNew: true,
    reconnection: false,
  }) as Client;
  sockets.push(socket);
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', () => resolve());
    socket.once('connect_error', (error: Error) => reject(error));
  });
  return socket;
}

async function join(socket: Client, roomId: string): Promise<RoomJoinResultDto> {
  const ack = await new Promise<Ack<RoomJoinResultDto>>((resolve) => {
    socket.emit('room:join', { roomId, sinceSeq: null }, resolve);
  });
  if (!ack.ok) throw new Error(`room:join failed: ${ack.error.code}`);
  return ack.data;
}

async function send(socket: Client, roomId: string, text: string): Promise<number> {
  const ack = await new Promise<Ack<SendMessageResultDto>>((resolve) => {
    socket.emit('message:send', { clientId: crypto.randomUUID(), roomId, text }, resolve);
  });
  if (!ack.ok) throw new Error(`message:send failed: ${ack.error.code}`);
  return ack.data.seq;
}

/** `GET /api/me` without a socket, to see what the room list would render. */
async function me(token: string): Promise<MeDto> {
  const response = await fetch(`${baseUrl}/api/me`, {
    headers: { authorization: `Bearer ${token}` },
  });
  expect(response.ok).toBe(true);
  return (await response.json()) as MeDto;
}

function read(socket: Client, roomId: string, upToSeq: number): Promise<Ack<{ upToSeq: number }>> {
  return new Promise((resolve) => {
    socket.emit('room:read', { roomId, upToSeq }, resolve);
  });
}

/** A room with an owner and one member, plus one socket each. */
async function roomWithTwoMembers(): Promise<{
  roomId: string;
  owner: GuestSessionDto;
  reader: GuestSessionDto;
  ownerSocket: Client;
  readerSocket: Client;
}> {
  const owner = await guest('Mira', 'pt-BR');
  const reader = await guest('Kenji', 'ja');
  const created = await post<{ room: RoomSummaryDto }>(
    '/api/rooms',
    { name: 'Read state' },
    owner.token,
  );
  const joined = await post<RoomMembersDto>(
    `/api/rooms/${created.room.code}/join`,
    {},
    reader.token,
  );
  const ownerSocket = await openSocket(owner.token);
  const readerSocket = await openSocket(reader.token);
  await join(ownerSocket, created.room.id);
  await join(readerSocket, joined.room.id);
  return { roomId: created.room.id, owner, reader, ownerSocket, readerSocket };
}

describe('ReadRoomSchema', () => {
  it('accepts a room id and a non-negative seq', () => {
    expect(ReadRoomSchema.safeParse({ roomId: ROOM_ID, upToSeq: 12 }).success).toBe(true);
  });

  it('rejects a negative seq', () => {
    expect(ReadRoomSchema.safeParse({ roomId: ROOM_ID, upToSeq: -1 }).success).toBe(false);
  });

  it('rejects an unknown key, so a client cannot name another user', () => {
    expect(ReadRoomSchema.safeParse({ roomId: ROOM_ID, upToSeq: 1, userId: ROOM_ID }).success).toBe(
      false,
    );
  });
});

describe('room:read', () => {
  it('acks the stored seq and tells the other members', async () => {
    const { roomId, reader, ownerSocket, readerSocket } = await roomWithTwoMembers();
    const seq = await send(ownerSocket, roomId, 'Bom dia');

    const seen = new Promise<{ roomId: string; userId: string; upToSeq: number }>((resolve) => {
      ownerSocket.once('room:read', resolve);
    });

    const ack = await read(readerSocket, roomId, seq);
    expect(ack.ok && ack.data.upToSeq).toBe(seq);

    const payload = await seen;
    expect(payload.userId).toBe(reader.user.id);
    expect(payload.upToSeq).toBe(seq);
  });

  it('never moves backwards when a stale tab reports an older seq', async () => {
    const { roomId, readerSocket, ownerSocket } = await roomWithTwoMembers();
    const first = await send(ownerSocket, roomId, 'one');
    const second = await send(ownerSocket, roomId, 'two');

    expect((await read(readerSocket, roomId, second)).ok).toBe(true);
    const stale = await read(readerSocket, roomId, first);
    expect(stale.ok && stale.data.upToSeq).toBe(second);
  });

  it('clamps a marker that is ahead of the room', async () => {
    const { roomId, readerSocket, ownerSocket } = await roomWithTwoMembers();
    const seq = await send(ownerSocket, roomId, 'only message');

    const ack = await read(readerSocket, roomId, 9_999);
    expect(ack.ok && ack.data.upToSeq).toBe(seq);
  });

  it('carries the marker back on rejoin, so "Seen" survives a reload', async () => {
    const { roomId, reader, readerSocket, ownerSocket } = await roomWithTwoMembers();
    const seq = await send(ownerSocket, roomId, 'persisted');
    await read(readerSocket, roomId, seq);

    const rejoined = await join(readerSocket, roomId);
    const member = rejoined.members.find((entry) => entry.userId === reader.user.id);
    expect(member?.lastReadSeq).toBe(seq);
  });

  it('counts unread messages per room, and clears them once read', async () => {
    const { roomId, reader, readerSocket, ownerSocket } = await roomWithTwoMembers();
    await send(ownerSocket, roomId, 'one');
    const newest = await send(ownerSocket, roomId, 'two');

    const before = await me(reader.token);
    const room = before.rooms.find((entry) => entry.id === roomId);
    expect(room?.unreadCount).toBe(2);

    await read(readerSocket, roomId, newest);

    const after = await me(reader.token);
    expect(after.rooms.find((entry) => entry.id === roomId)?.unreadCount).toBe(0);
  });

  it('never reports a negative unread count', async () => {
    const { roomId, reader } = await roomWithTwoMembers();

    const result = await me(reader.token);
    expect(result.rooms.find((entry) => entry.id === roomId)?.unreadCount).toBe(0);
  });

  it('refuses a non-member and changes nothing', async () => {
    const { roomId } = await roomWithTwoMembers();
    const stranger = await guest('Sam', 'en');
    const strangerSocket = await openSocket(stranger.token);

    const ack = await read(strangerSocket, roomId, 1);
    expect(ack.ok).toBe(false);
    if (!ack.ok) expect(ack.error.code).toBe('ROOM_NOT_MEMBER');
  });
});
