/**
 * Per-room translator routing (T-TR-09, FR-27, Phase 6.6).
 *
 * The room's choice must reach every path that translates: the fan-out for a new message,
 * an on-demand `message:translate`, and a background retry. The cache is keyed by provider
 * name, so switching back to the default can never serve the other vendor's text.
 */

import { describe, expect, it } from 'vitest';
import type { SessionUser } from '@babelbridge/shared';
import { createMemoryUsageCounter } from '../src/budget/counter.js';
import { createBudgetService } from '../src/budget/service.js';
import { createLogger } from '../src/logger.js';
import {
  createFakeProvider,
  type ProviderRegistry,
  type TranslateInput,
  type TranslationProvider,
} from '../src/providers/index.js';
import { createMessageService } from '../src/services/messages.js';
import {
  createMemoryIdempotency,
  createMemorySequence,
  createMemoryStore,
} from '../src/store/memory.js';
import type { Store } from '../src/store/ports.js';
import { createMemoryTranslationCache } from '../src/translation/cache.js';
import { createTranslationService, type TranslationService } from '../src/translation/service.js';

const logger = createLogger({ level: 'error', sink: () => undefined });

/** A second vendor with a distinct name, so the output proves who answered. */
function namedProvider(name: 'deepl'): {
  provider: TranslationProvider;
  calls: TranslateInput[];
} {
  const calls: TranslateInput[] = [];
  return {
    calls,
    provider: {
      name,
      supports: () => true,
      translate: async (input) => {
        calls.push(input);
        return {
          text: `[${name}:${input.targetLang}] ${input.text}`,
          detectedSourceLang: input.sourceLang ?? 'und',
          provider: name,
          billedChars: input.text.length,
        };
      },
      healthCheck: async () => ({ ok: true }),
    },
  };
}

type Fixture = {
  store: Store;
  translation: TranslationService;
  registry: ProviderRegistry;
  defaultCalls: TranslateInput[];
  deeplCalls: TranslateInput[];
  roomId: string;
  author: SessionUser;
  reader: SessionUser;
  messageId: string;
};

async function setup(): Promise<Fixture> {
  const store = createMemoryStore();
  const defaultBase = createFakeProvider();
  const defaultCalls: TranslateInput[] = [];
  const defaultProvider: TranslationProvider = {
    name: 'fake',
    supports: defaultBase.supports,
    translate: async (input, signal) => {
      defaultCalls.push(input);
      return defaultBase.translate(input, signal);
    },
    healthCheck: defaultBase.healthCheck,
  };

  const { provider: deepl, calls: deeplCalls } = namedProvider('deepl');
  const registry: ProviderRegistry = {
    defaultProvider,
    byPreference: { deepl },
    available: ['default', 'deepl'],
  };

  const budget = createBudgetService({
    counter: createMemoryUsageCounter(),
    limits: {
      guestMonthlyChars: 1_000_000,
      userMonthlyChars: 1_000_000,
      globalDailyChars: 1_000_000,
    },
    logger,
  });

  const authorRow = await store.createUser({ displayName: 'Mira', language: 'en' });
  const readerRow = await store.createUser({ displayName: 'Kenji', language: 'ja' });
  const room = await store.createRoomWithOwner({
    name: 'Support',
    code: 'TRUST345',
    defaultLanguage: 'en',
    ownerId: authorRow.id,
  });
  await store.addMember(room.id, readerRow.id, 'member');

  const translation = createTranslationService({
    provider: defaultProvider,
    cache: createMemoryTranslationCache(),
    store,
    budget,
    logger,
    maxFanoutLangs: 5,
    timeoutMs: 100,
    providers: registry,
  });

  const author: SessionUser = {
    id: authorRow.id,
    displayName: authorRow.displayName,
    language: authorRow.language,
    isGuest: authorRow.isGuest,
  };
  const reader: SessionUser = {
    id: readerRow.id,
    displayName: readerRow.displayName,
    language: readerRow.language,
    isGuest: readerRow.isGuest,
  };

  const messages = createMessageService({
    store,
    sequence: createMemorySequence(),
    idempotency: createMemoryIdempotency(),
    logger,
  });
  const sent = await messages.send(author, {
    clientId: crypto.randomUUID(),
    roomId: room.id,
    text: 'The release train leaves on Friday.',
  });

  return {
    store,
    translation,
    registry,
    defaultCalls,
    deeplCalls,
    roomId: room.id,
    author,
    reader,
    messageId: sent.messageId,
  };
}

describe('translation:per-room provider', () => {
  it('uses the room vendor for the fan-out, and the server default for another room', async () => {
    const fixture = await setup();
    await fixture.store.setRoomProvider(fixture.roomId, 'deepl');

    const result = await fixture.translation.translateForRoom({
      messageId: fixture.messageId,
      text: 'The release train leaves on Friday.',
      sourceLang: 'en',
      roomId: fixture.roomId,
      authorId: fixture.author.id,
      authorIsGuest: fixture.author.isGuest,
    });

    expect(fixture.deeplCalls).toHaveLength(1);
    expect(fixture.defaultCalls).toHaveLength(0);
    expect(result.translations.ja?.text).toBe(
      '[deepl:ja] The release train leaves on Friday.',
    );
    expect(result.translations.ja?.provider).toBe('deepl');
  });

  it('keeps one cache entry per vendor, so switching back is a fresh call', async () => {
    const fixture = await setup();
    const text = 'The release train leaves on Friday.';
    const fanout = (): ReturnType<TranslationService['translateForRoom']> =>
      fixture.translation.translateForRoom({
        messageId: fixture.messageId,
        text,
        sourceLang: 'en',
        roomId: fixture.roomId,
        authorId: fixture.author.id,
        authorIsGuest: fixture.author.isGuest,
      });

    const first = await fanout();
    expect(first.translations.ja?.status).toBe('translated');

    await fixture.store.setRoomProvider(fixture.roomId, 'deepl');
    const second = await fanout();
    expect(second.translations.ja?.text).toBe(`[deepl:ja] ${text}`);
    expect(second.translations.ja?.status).toBe('translated');

    // Back to the default: the default vendor's cached text is still there.
    await fixture.store.setRoomProvider(fixture.roomId, 'default');
    const third = await fanout();
    expect(third.translations.ja?.text).toBe(`[ja] ${text}`);
    expect(third.translations.ja?.status).toBe('cached');
    expect(fixture.deeplCalls).toHaveLength(1);
  });

  it('uses the room vendor for an on-demand translate too', async () => {
    const fixture = await setup();
    await fixture.store.setRoomProvider(fixture.roomId, 'deepl');

    const result = await fixture.translation.translateOne({
      messageId: fixture.messageId,
      text: 'The release train leaves on Friday.',
      sourceLang: 'en',
      targetLang: 'ja',
      roomId: fixture.roomId,
    });

    expect(result.text).toBe('[deepl:ja] The release train leaves on Friday.');
    expect(fixture.defaultCalls).toHaveLength(0);
  });

  it('falls back to the server default when the room choice is no longer reachable', async () => {
    const fixture = await setup();
    await fixture.store.setRoomProvider(fixture.roomId, 'deepl');
    // A deployment can lose a vendor between two boots; the room row still names it.
    const withoutDeepL = { ...fixture.registry, byPreference: {} };

    const translation = createTranslationService({
      provider: fixture.registry.defaultProvider,
      cache: createMemoryTranslationCache(),
      store: fixture.store,
      budget: createBudgetService({
        counter: createMemoryUsageCounter(),
        limits: {
          guestMonthlyChars: 1_000_000,
          userMonthlyChars: 1_000_000,
          globalDailyChars: 1_000_000,
        },
        logger,
      }),
      logger,
      maxFanoutLangs: 5,
      providers: withoutDeepL,
    });

    const result = await translation.translateOne({
      messageId: fixture.messageId,
      text: 'The release train leaves on Friday.',
      sourceLang: 'en',
      targetLang: 'ja',
      roomId: fixture.roomId,
    });

    expect(result.status).toBe('translated');
    expect(result.provider).toBe('fake');
  });
});
