/**
 * Load smoke (NFR-03, docs/04 task 5.6): 50 sockets, 10 messages per second, record p95.
 *
 * It boots the real app in-process and drives it over real HTTP and WebSocket, because the
 * shipped per-IP limits (10 connects and 10 guest sign-ups per minute) correctly refuse 50
 * loopback clients. This harness therefore uses a real limiter with never-biting limits —
 * the same seam the behaviour tests use — and reports what it measured rather than
 * pretending the production limits allow this load.
 *
 * Run: `npm --prefix apps/server run load:smoke`
 * Tune: SOCKETS=50 RATE=10 SECONDS=20 P95_LIMIT_MS=900
 *
 * The measurement is an ack round-trip on one process, so it includes harness scheduling.
 * Treat it as a regression guard, not a capacity number.
 */

import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type {
  ClientToServerEvents,
  GuestSessionDto,
  ServerToClientEvents,
} from '@babelbridge/shared';
import { io as connect, type Socket } from 'socket.io-client';
import { createTokenService } from '../src/auth/tokens.js';
import { createMemoryUsageCounter } from '../src/budget/counter.js';
import { createBudgetService } from '../src/budget/service.js';
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/http/app.js';
import { createLogger } from '../src/logger.js';
import { createFakeProvider } from '../src/providers/index.js';
import { createRoomEvictionHub } from '../src/realtime/eviction.js';
import { attachRealtime } from '../src/realtime/server.js';
import { createRateLimiter } from '../src/security/rate-limit.js';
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

type Client = Socket<ServerToClientEvents, ClientToServerEvents>;

const ACK_TIMEOUT_MS = 5_000;
const DRAIN_TIMEOUT_MS = 10_000;
const NEVER = { limit: 1_000_000, windowMs: 1_000 } as const;
/** Readers in two other languages, so every message exercises one fan-out. */
const LANGUAGES = ['en', 'ja', 'pt-BR'] as const;

function setting(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} must be a positive number`);
  return value;
}

const socketCount = Math.floor(setting('SOCKETS', 50));
const messagesPerSecond = setting('RATE', 10);
const seconds = setting('SECONDS', 20);
const p95LimitMs = setting('P95_LIMIT_MS', 900);

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function percentile(sorted: readonly number[], fraction: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.ceil(fraction * sorted.length) - 1);
  return Math.round((sorted[Math.max(0, index)] ?? 0) * 10) / 10;
}

const logger = createLogger({ level: 'error', sink: () => undefined });
const config = loadConfig({
  DATABASE_URL: 'postgresql://babel:babel@localhost:5432/babelbridge',
  REDIS_URL: 'redis://localhost:6379/0',
  JWT_SECRET: 'local-dev-only-3f9c1a7e5b2d8c4f6a0e9b7d5c3a1f8e',
  STORE: 'memory',
  PROVIDER: 'fake',
  APP_ENV: 'local',
} as NodeJS.ProcessEnv);

const store = createMemoryStore();
const tokens = createTokenService(config.jwtSecret);
const messages = createMessageService({
  store,
  sequence: createMemorySequence(),
  idempotency: createMemoryIdempotency(),
  logger,
});
const translation = createTranslationService({
  provider: createFakeProvider(),
  cache: createMemoryTranslationCache(),
  store,
  budget: createBudgetService({
    counter: createMemoryUsageCounter(),
    limits: { guestMonthlyChars: 1_000_000, userMonthlyChars: 1_000_000, globalDailyChars: 1_000_000 },
    logger,
  }),
  logger,
  maxFanoutLangs: config.limits.maxFanoutLangs,
});
const rooms = createRoomService({ store });
const eviction = createRoomEvictionHub();
const limiter = createRateLimiter({
  limits: {
    connect: NEVER,
    auth: NEVER,
    roomCreate: NEVER,
    join: NEVER,
    send: NEVER,
    roomMessage: NEVER,
    translate: NEVER,
  },
});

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
if (address === null || typeof address === 'string') throw new Error('expected an IP listener');
const baseUrl = `http://127.0.0.1:${(address as AddressInfo).port}`;

async function post<T>(path: string, body: unknown, token?: string): Promise<T> {
  const response = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`${path} returned HTTP ${response.status}`);
  return (await response.json()) as T;
}

const guests: GuestSessionDto[] = [];
for (let index = 0; index < socketCount; index += 1) {
  guests.push(
    await post<GuestSessionDto>('/api/auth/guest', {
      displayName: `Load ${index + 1}`,
      language: LANGUAGES[index % LANGUAGES.length] ?? 'en',
    }),
  );
}

const owner = guests[0];
if (owner === undefined) throw new Error('no sockets requested');
const created = await post<{ room: { id: string; code: string } }>(
  '/api/rooms',
  { name: 'Load smoke', defaultLanguage: 'en' },
  owner.token,
);
const roomId = created.room.id;

// The creator is a member already; everyone else joins by code, exactly as the UI does.
for (const guest of guests.slice(1)) {
  await post(`/api/rooms/${encodeURIComponent(created.room.code)}/join`, {}, guest.token);
}

const sockets: Client[] = guests.map((guest) =>
  connect(baseUrl, {
    path: '/socket.io',
    transports: ['websocket'],
    auth: { token: guest.token },
  }),
);

function join(socket: Client): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('room:join ack timed out')), ACK_TIMEOUT_MS * 2);
    socket.emit('room:join', { roomId, sinceSeq: null }, (response) => {
      clearTimeout(timer);
      if (response.ok) resolve();
      else reject(new Error(`room:join failed: ${response.error.code}`));
    });
  });
}

await Promise.all(sockets.map((socket) => join(socket)));

const latencies: number[] = [];
const errors = new Map<string, number>();
let pending = 0;

function sendFrom(socket: Client): void {
  const clientId = randomUUID();
  const startedAt = performance.now();
  let settled = false;
  pending += 1;

  const timeout = setTimeout(() => {
    if (settled) return;
    settled = true;
    pending -= 1;
    errors.set('ACK_TIMEOUT', (errors.get('ACK_TIMEOUT') ?? 0) + 1);
  }, ACK_TIMEOUT_MS);

  socket.emit('message:send', { clientId, roomId, text: 'load smoke message' }, (response) => {
    if (settled) return;
    settled = true;
    clearTimeout(timeout);
    pending -= 1;
    latencies.push(performance.now() - startedAt);
    if (!response.ok) {
      errors.set(response.error.code, (errors.get(response.error.code) ?? 0) + 1);
    }
  });
}

const planned = Math.round(messagesPerSecond * seconds);
const rssStartMb = process.memoryUsage().rss / 1_048_576;
const loadStartedAt = Date.now();

for (let index = 0; index < planned; index += 1) {
  const target = sockets[index % sockets.length];
  if (target === undefined) break;
  sendFrom(target);
  await delay(1_000 / messagesPerSecond);
}

const drainDeadline = Date.now() + DRAIN_TIMEOUT_MS;
while (pending > 0 && Date.now() < drainDeadline) await delay(25);

const elapsedSec = (Date.now() - loadStartedAt) / 1_000;
const sorted = [...latencies].sort((a, b) => a - b);
const p95 = percentile(sorted, 0.95);
const reported = {
  sockets: socketCount,
  targetMsgsPerSecond: messagesPerSecond,
  seconds,
  sent: planned,
  acked: latencies.length,
  achievedMsgsPerSecond: Math.round((latencies.length / elapsedSec) * 10) / 10,
  errors: Object.fromEntries(errors),
  p50Ms: percentile(sorted, 0.5),
  p95Ms: p95,
  p99Ms: percentile(sorted, 0.99),
  maxMs: Math.round((sorted[sorted.length - 1] ?? 0) * 10) / 10,
  p95LimitMs,
  rssStartMb: Math.round(rssStartMb),
  rssEndMb: Math.round(process.memoryUsage().rss / 1_048_576),
  pass: errors.size === 0 && latencies.length === planned && p95 <= p95LimitMs,
};

process.stdout.write(`${JSON.stringify(reported, null, 2)}\n`);

for (const socket of sockets) socket.disconnect();
await realtime.close();
await new Promise<void>((resolve) => server.close(() => resolve()));

process.exit(reported.pass ? 0 : 1);
