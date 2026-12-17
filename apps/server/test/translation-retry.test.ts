/**
 * Background retry for failed translations (FR-19, docs/04 task 2.10).
 *
 * Two layers are asserted:
 *   1. the queue itself — bounded attempts, dedupe, non-retryable codes ignored, and a
 *      recovery that stores exactly one translation;
 *   2. the socket path — a reader gets the original, an honest `failed` entry, and then
 *      the recovered translation, with the message never sent or stored twice.
 */

import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  Ack,
  ClientToServerEvents,
  GuestSessionDto,
  MessageDto,
  RoomJoinResultDto,
  SendMessageResultDto,
  ServerToClientEvents,
  TranslationDto,
} from '@babelbridge/shared';
import { AppError } from '@babelbridge/shared';
import { io as connect, type Socket } from 'socket.io-client';
import { createTokenService } from '../src/auth/tokens.js';
import { createMemoryUsageCounter } from '../src/budget/counter.js';
import { createBudgetService } from '../src/budget/service.js';
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/http/app.js';
import { createLogger } from '../src/logger.js';
import {
  createFakeProvider,
  type TranslateInput,
  type TranslationProvider,
} from '../src/providers/index.js';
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
import { generousLimiter } from './support/generous-limits.js';
import { createMemoryTranslationCache } from '../src/translation/cache.js';
import {
  createTranslationRetryQueue,
  type DeliveredRetry,
} from '../src/translation/retry.js';
import { createTranslationService } from '../src/translation/service.js';

const logger = createLogger({ level: 'error', sink: () => undefined });

/** Fails the first `failures` calls, then behaves like the deterministic fake. */
function flakyProvider(failures: number): { provider: TranslationProvider; calls: TranslateInput[] } {
  const base = createFakeProvider();
  const calls: TranslateInput[] = [];
  let remaining = failures;

  return {
    calls,
    provider: {
      name: 'fake',
      supports: base.supports,
      translate: async (input, signal) => {
        calls.push(input);
        if (remaining > 0) {
          remaining -= 1;
          throw new AppError('PROVIDER_UNAVAILABLE');
        }
        return base.translate(input, signal);
      },
      healthCheck: base.healthCheck,
    },
  };
}

async function queueFixture(behaviour: { failures: number }) {
  const store = createMemoryStore();
  const { provider, calls } = flakyProvider(behaviour.failures);
  const budget = createBudgetService({
    counter: createMemoryUsageCounter(),
    limits: { guestMonthlyChars: 1_000_000, userMonthlyChars: 1_000_000, globalDailyChars: 1_000_000 },
    logger,
  });
  const translation = createTranslationService({
    provider,
    cache: createMemoryTranslationCache(),
    store,
    budget,
    logger,
    maxFanoutLangs: 5,
  });
  const messages = createMessageService({
    store,
    sequence: createMemorySequence(),
    idempotency: createMemoryIdempotency(),
    logger,
  });

  const author = await store.createUser({ displayName: 'Mira', language: 'pt-BR' });
  const reader = await store.createUser({ displayName: 'Kenji', language: 'ja' });
  const room = await store.createRoomWithOwner({
    name: 'Design sync',
    code: 'RETRY234',
    defaultLanguage: author.language,
    ownerId: author.id,
  });
  await store.addMember(room.id, reader.id, 'member');

  const sent = await messages.send(
    { id: author.id, displayName: author.displayName, language: author.language, isGuest: author.isGuest },
    { clientId: randomUUID(), roomId: room.id, text: 'Bom dia' },
  );

  return { store, translation, calls, room, sent, author };
}

describe('translation retry queue', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('retries with backoff and delivers the translation once the provider recovers', async () => {
    vi.useFakeTimers();
    const fixture = await queueFixture({ failures: 1 });
    const delivered: DeliveredRetry[] = [];
    const queue = createTranslationRetryQueue({
      translation: fixture.translation,
      logger,
      deliver: (event) => delivered.push(event),
      delaysMs: [5_000, 20_000, 60_000],
    });

    const target = {
      messageId: fixture.sent.messageId,
      roomId: fixture.room.id,
      text: fixture.sent.message.text,
      sourceLang: 'pt-BR',
      targetLang: 'ja',
      authorId: fixture.author.id,
      authorIsGuest: fixture.author.isGuest,
    };

    queue.enqueueFailure({ ...target, code: 'PROVIDER_UNAVAILABLE' });
    expect(queue.pending()).toBe(1);

    // Nothing before the first delay; the first attempt fails and re-arms.
    await vi.advanceTimersByTimeAsync(4_999);
    expect(fixture.calls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(fixture.calls).toHaveLength(1);
    expect(delivered).toEqual([]);
    expect(queue.pending()).toBe(1);

    // Second attempt (20 s later) succeeds.
    await vi.advanceTimersByTimeAsync(20_000);
    expect(fixture.calls).toHaveLength(2);
    expect(delivered).toHaveLength(1);
    expect(queue.pending()).toBe(0);

    const event = delivered[0];
    expect(event?.messageId).toBe(fixture.sent.messageId);
    expect(event?.roomId).toBe(fixture.room.id);
    expect(event?.targetLang).toBe('ja');
    expect(event?.translation).toMatchObject({
      text: `[ja] ${fixture.sent.message.text}`,
      status: 'translated',
      provider: 'fake',
    });

    // The recovered translation is written to history exactly once, keyed to the same message.
    const rows = await fixture.store.listTranslations([fixture.sent.messageId], 'ja');
    expect(rows.size).toBe(1);
    expect(rows.get(fixture.sent.messageId)?.text).toBe(`[ja] ${fixture.sent.message.text}`);

    // No further attempts, and therefore no duplicate broadcast.
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(fixture.calls).toHaveLength(2);
    expect(delivered).toHaveLength(1);
    queue.close();
  });

  it('ignores a failure that a retry cannot fix', async () => {
    vi.useFakeTimers();
    const fixture = await queueFixture({ failures: 0 });
    const delivered: DeliveredRetry[] = [];
    const queue = createTranslationRetryQueue({
      translation: fixture.translation,
      logger,
      deliver: (event) => delivered.push(event),
      delaysMs: [5_000],
    });

    queue.enqueueFailure({
      messageId: fixture.sent.messageId,
      roomId: fixture.room.id,
      text: fixture.sent.message.text,
      sourceLang: 'pt-BR',
      targetLang: 'ja',
      authorId: fixture.author.id,
      authorIsGuest: fixture.author.isGuest,
      code: 'BUDGET_EXHAUSTED',
    });

    expect(queue.pending()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fixture.calls).toHaveLength(0);
    expect(delivered).toEqual([]);
    queue.close();
  });

  it('keeps one wait per (message, language)', async () => {
    vi.useFakeTimers();
    const fixture = await queueFixture({ failures: 0 });
    const delivered: DeliveredRetry[] = [];
    const queue = createTranslationRetryQueue({
      translation: fixture.translation,
      logger,
      deliver: (event) => delivered.push(event),
      delaysMs: [5_000],
    });

    const target = {
      messageId: fixture.sent.messageId,
      roomId: fixture.room.id,
      text: fixture.sent.message.text,
      sourceLang: 'pt-BR',
      targetLang: 'ja',
      authorId: fixture.author.id,
      authorIsGuest: fixture.author.isGuest,
      code: 'PROVIDER_TIMEOUT' as const,
    };

    queue.enqueueFailure(target);
    queue.enqueueFailure(target);
    expect(queue.pending()).toBe(1);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(fixture.calls).toHaveLength(1);
    expect(delivered).toHaveLength(1);
    queue.close();
  });

  it('gives up after the last delay without broadcasting anything', async () => {
    vi.useFakeTimers();
    const fixture = await queueFixture({ failures: 3 });
    const delivered: DeliveredRetry[] = [];
    const queue = createTranslationRetryQueue({
      translation: fixture.translation,
      logger,
      deliver: (event) => delivered.push(event),
      delaysMs: [5_000, 20_000, 60_000],
    });

    queue.enqueueFailure({
      messageId: fixture.sent.messageId,
      roomId: fixture.room.id,
      text: fixture.sent.message.text,
      sourceLang: 'pt-BR',
      targetLang: 'ja',
      authorId: fixture.author.id,
      authorIsGuest: fixture.author.isGuest,
      code: 'PROVIDER_UNAVAILABLE',
    });

    // Exactly one attempt per delay, then silence: a reader already has the original.
    await vi.advanceTimersByTimeAsync(5_000 + 20_000 + 60_000 + 60_000);
    expect(fixture.calls).toHaveLength(3);
    expect(delivered).toEqual([]);
    expect(queue.pending()).toBe(0);
    queue.close();
  });

  it('cancels pending attempts on close', async () => {
    vi.useFakeTimers();
    const fixture = await queueFixture({ failures: 0 });
    const delivered: DeliveredRetry[] = [];
    const queue = createTranslationRetryQueue({
      translation: fixture.translation,
      logger,
      deliver: (event) => delivered.push(event),
      delaysMs: [5_000],
    });

    queue.enqueueFailure({
      messageId: fixture.sent.messageId,
      roomId: fixture.room.id,
      text: fixture.sent.message.text,
      sourceLang: 'pt-BR',
      targetLang: 'ja',
      authorId: fixture.author.id,
      authorIsGuest: fixture.author.isGuest,
      code: 'PROVIDER_UNAVAILABLE',
    });
    queue.close();

    await vi.advanceTimersByTimeAsync(60_000);
    expect(fixture.calls).toHaveLength(0);
    expect(delivered).toEqual([]);
  });
});

describe('recovery over the socket', () => {
  const config = loadConfig({
    DATABASE_URL: 'postgresql://babel:babel@localhost:5432/babelbridge',
    REDIS_URL: 'redis://localhost:6379/0',
    JWT_SECRET: 'local-dev-only-3f9c1a7e5b2d8c4f6a0e9b7d5c3a1f8e',
    STORE: 'memory',
  } as NodeJS.ProcessEnv);

  type Client = Socket<ServerToClientEvents, ClientToServerEvents>;

  it('delivers the original as failed, then the recovered translation, with one message row', async () => {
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
    const { provider, calls } = flakyProvider(1);
    const translation = createTranslationService({
      provider,
      cache: createMemoryTranslationCache(),
      store,
      budget,
      logger,
      maxFanoutLangs: 5,
    });
    const eviction = createRoomEvictionHub();
    const rooms = createRoomService({ store });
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

    const server: Server = createServer(app);
    let realtime: RealtimeHandle | undefined;
    const sockets: Client[] = [];

    try {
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
        // Real backoff is minutes; the behaviour under test is what happens after it.
        retryDelaysMs: [30],
      });

      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      if (address === null || typeof address === 'string') throw new Error('expected an IP port');
      const baseUrl = `http://127.0.0.1:${(address as AddressInfo).port}`;

      const post = async <T>(path: string, body: unknown, token?: string): Promise<T> => {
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
      };

      const mira = await post<GuestSessionDto>('/api/auth/guest', {
        displayName: 'Mira',
        language: 'pt-BR',
      });
      const kenji = await post<GuestSessionDto>('/api/auth/guest', {
        displayName: 'Kenji',
        language: 'ja',
      });
      const created = await post<{ room: { id: string; code: string } }>(
        '/api/rooms',
        { name: 'Design sync' },
        mira.token,
      );
      await post(`/api/rooms/${created.room.code}/join`, {}, kenji.token);

      const open = async (token: string): Promise<Client> => {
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
      };

      const join = async (socket: Client): Promise<RoomJoinResultDto> => {
        const ack = await new Promise<Ack<RoomJoinResultDto>>((resolve) => {
          socket.emit('room:join', { roomId: created.room.id, sinceSeq: null }, resolve);
        });
        if (!ack.ok) throw new Error(`room:join failed: ${ack.error.code}`);
        return ack.data;
      };

      const a = await open(mira.token);
      const b = await open(kenji.token);
      await join(a);
      await join(b);

      const broadcasts: MessageDto[] = [];
      const events: {
        translations: Record<string, TranslationDto>;
        failed?: Record<string, { code: string }>;
      }[] = [];
      const recovered = new Promise<(typeof events)[number]>((resolve) => {
        b.on('message:new', (payload) => broadcasts.push(payload.message));
        b.on('message:translated', (payload) => {
          events.push(payload);
          if (Object.keys(payload.translations).length > 0) resolve(payload);
        });
      });

      const text = 'Boa tarde, Kenji';
      const sent = await new Promise<Ack<SendMessageResultDto>>((resolve) => {
        a.emit('message:send', { clientId: randomUUID(), roomId: created.room.id, text }, resolve);
      });
      expect(sent.ok).toBe(true);

      const success = await recovered;

      // First pass: the message arrived as the plain original, marked failed for ja.
      expect(broadcasts.map((message) => message.text)).toEqual([text]);
      expect(events[0]?.translations).toEqual({});
      expect(events[0]?.failed).toEqual({ ja: { code: 'PROVIDER_UNAVAILABLE' } });

      // Then the background retry landed, for the same message id.
      expect(success.translations.ja?.text).toBe(`[ja] ${text}`);
      expect(success.translations.ja?.status).toBe('translated');
      expect(calls).toHaveLength(2);

      // No duplicate: one broadcast and one row, with the translation attached in history.
      expect(broadcasts).toHaveLength(1);
      const history = await join(b);
      expect(history.messages).toHaveLength(1);
      expect(history.messages[0]?.text).toBe(text);
      expect(history.messages[0]?.translations.ja?.text).toBe(`[ja] ${text}`);
    } finally {
      for (const socket of sockets) socket.disconnect();
      await realtime?.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
