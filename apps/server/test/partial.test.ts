/**
 * Partial translation tests (T-TR-09, FR-48, Phase 6.1).
 *
 * The observable promises: the parts rebuild the original text, a short message is still
 * one call, a long one calls once per part, and the reader hears the text grow in order.
 */

import { describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createMemoryUsageCounter } from '../src/budget/counter.js';
import { createBudgetService } from '../src/budget/service.js';
import { createLogger } from '../src/logger.js';
import { createFakeProvider, type TranslateInput } from '../src/providers/index.js';
import type { TranslationProvider } from '../src/providers/index.js';
import { createMemoryStore } from '../src/store/memory.js';
import { createMemoryTranslationCache } from '../src/translation/cache.js';
import { splitForTranslation } from '../src/translation/sentences.js';
import {
  createTranslationService,
  type TranslationService,
} from '../src/translation/service.js';

const logger = createLogger({ level: 'error', sink: () => undefined });

const LONG_TEXT =
  'The release train leaves on Friday morning, and the doors close ten minutes before that. ' +
  'Please check the changelog before you write the announcement for the team. ' +
  'Every product name stays the way the glossary spells it, in every language. ' +
  'Thanks for reading this long message all the way to the end of it today.';

function countingProvider(): { provider: TranslationProvider; calls: TranslateInput[] } {
  const base = createFakeProvider();
  const calls: TranslateInput[] = [];
  return {
    calls,
    provider: {
      name: base.name,
      supports: base.supports,
      translate: async (input, signal) => {
        calls.push(input);
        return base.translate(input, signal);
      },
      healthCheck: base.healthCheck,
    },
  };
}

type Fixture = {
  translation: TranslationService;
  calls: TranslateInput[];
  store: ReturnType<typeof createMemoryStore>;
  roomId: string;
  authorId: string;
};

async function setup(): Promise<Fixture> {
  const store = createMemoryStore();
  const { provider, calls } = countingProvider();
  const author = await store.createUser({ displayName: 'Mira', language: 'en' });
  const reader = await store.createUser({ displayName: 'Kenji', language: 'ja' });
  const room = await store.createRoomWithOwner({
    name: 'Release train',
    code: 'PART2345',
    defaultLanguage: 'en',
    ownerId: author.id,
  });
  await store.addMember(room.id, reader.id, 'member');

  return {
    translation: createTranslationService({
      provider,
      cache: createMemoryTranslationCache(),
      store,
      budget: createBudgetService({
        counter: createMemoryUsageCounter(),
        limits: {
          guestMonthlyChars: 10_000_000,
          userMonthlyChars: 10_000_000,
          globalDailyChars: 10_000_000,
        },
        logger,
      }),
      logger,
      maxFanoutLangs: 5,
      timeoutMs: 200,
    }),
    calls,
    store,
    roomId: room.id,
    authorId: author.id,
  };
}

function fanout(fixture: Fixture, text: string, onPartial?: (lang: string, text: string) => void) {
  return fixture.translation.translateForRoom({
    messageId: randomUUID(),
    text,
    sourceLang: 'en',
    roomId: fixture.roomId,
    authorId: fixture.authorId,
    authorIsGuest: true,
    ...(onPartial === undefined ? {} : { onPartial }),
  });
}

describe('partial:split', () => {
  it('rebuilds the original text from its parts', () => {
    const parts = splitForTranslation(LONG_TEXT);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.join('')).toBe(LONG_TEXT);
  });

  it('keeps short text and a single long sentence in one part', () => {
    expect(splitForTranslation('One short message.')).toEqual(['One short message.']);
    const oneSentence = `${'word '.repeat(80)}end.`;
    expect(splitForTranslation(oneSentence)).toEqual([oneSentence]);
  });

  it('never makes more than four parts', () => {
    const many = Array.from({ length: 20 }, (_, index) => `Sentence number ${index} is here. `).join(
      '',
    );
    const parts = splitForTranslation(many);
    expect(parts.length).toBeLessThanOrEqual(4);
    expect(parts.join('')).toBe(many);
  });
});

describe('partial:fan-out', () => {
  it('sends a short message in one call and never reports a part', async () => {
    const fixture = await setup();
    const seen: { lang: string; text: string }[] = [];

    const result = await fanout(fixture, 'Short and sweet.', (lang, text) => {
      seen.push({ lang, text });
    });

    expect(seen).toEqual([]);
    expect(fixture.calls).toHaveLength(1);
    expect(result.translations.ja?.text).toBe('[ja] Short and sweet.');
  });

  it('translates a long message in parts, in order, and ends with the whole text', async () => {
    const fixture = await setup();
    const parts = splitForTranslation(LONG_TEXT);
    const seen: string[] = [];

    const result = await fanout(fixture, LONG_TEXT, (lang, text) => {
      expect(lang).toBe('ja');
      seen.push(text);
    });

    // One provider call per part, and one event fewer than parts.
    expect(fixture.calls).toHaveLength(parts.length);
    expect(seen).toHaveLength(parts.length - 1);
    for (const [index, text] of seen.entries()) {
      // Each event holds everything translated so far: the text only grows.
      expect(text).toBe(parts.slice(0, index + 1).map((part) => `[ja] ${part}`).join(''));
      if (index > 0) expect(seen[index - 1]?.length ?? 0).toBeLessThan(text.length);
    }

    const whole = result.translations.ja?.text ?? '';
    expect(whole).toBe(parts.map((part) => `[ja] ${part}`).join(''));
    expect(whole.length).toBeGreaterThan(seen.at(-1)?.length ?? 0);
  });

  it('stores the whole message, not the last part, and serves a repeat from the cache', async () => {
    const fixture = await setup();
    const message = await fixture.store.createMessage({
      id: randomUUID(),
      roomId: fixture.roomId,
      authorId: fixture.authorId,
      clientId: randomUUID(),
      seq: 1,
      text: LONG_TEXT,
      detectedSourceLang: null,
    });
    const parts = splitForTranslation(LONG_TEXT);

    const first = await fixture.translation.translateForRoom({
      messageId: message.record.id,
      text: LONG_TEXT,
      sourceLang: 'en',
      roomId: fixture.roomId,
      authorId: fixture.authorId,
      authorIsGuest: true,
    });
    expect(fixture.calls).toHaveLength(parts.length);

    // A row in the history is the joined text, never a single sentence.
    const stored = await fixture.store.listTranslations([message.record.id], 'ja');
    expect(stored.get(message.record.id)?.text).toBe(first.translations.ja?.text);

    // The same text again is free: every part was cached under its own key.
    const second = await fixture.translation.translateForRoom({
      messageId: message.record.id,
      text: LONG_TEXT,
      sourceLang: 'en',
      roomId: fixture.roomId,
      authorId: fixture.authorId,
      authorIsGuest: true,
    });
    expect(fixture.calls).toHaveLength(parts.length);
    expect(second.translations.ja?.status).toBe('cached');
    expect(second.translations.ja?.text).toBe(first.translations.ja?.text);
  });

  it('keeps the original when a part fails, and says so', async () => {
    const base = createFakeProvider();
    const store = createMemoryStore();
    let call = 0;
    const provider: TranslationProvider = {
      name: base.name,
      supports: base.supports,
      translate: async (input, signal) => {
        call += 1;
        // The second call (the second sentence) fails: the message must not half-arrive.
        if (call === 2) throw new Error('upstream 500');
        return base.translate(input, signal);
      },
      healthCheck: base.healthCheck,
    };
    const author = await store.createUser({ displayName: 'Mira', language: 'en' });
    const reader = await store.createUser({ displayName: 'Kenji', language: 'ja' });
    const room = await store.createRoomWithOwner({
      name: 'Release train',
      code: 'PART3456',
      defaultLanguage: 'en',
      ownerId: author.id,
    });
    await store.addMember(room.id, reader.id, 'member');

    const translation = createTranslationService({
      provider,
      cache: createMemoryTranslationCache(),
      store,
      budget: createBudgetService({
        counter: createMemoryUsageCounter(),
        limits: {
          guestMonthlyChars: 10_000_000,
          userMonthlyChars: 10_000_000,
          globalDailyChars: 10_000_000,
        },
        logger,
      }),
      logger,
      maxFanoutLangs: 5,
      timeoutMs: 200,
    });

    const seen: string[] = [];
    const result = await translation.translateForRoom({
      messageId: randomUUID(),
      text: LONG_TEXT,
      sourceLang: 'en',
      roomId: room.id,
      authorId: author.id,
      authorIsGuest: true,
      onPartial: (_lang, text) => {
        seen.push(text);
      },
    });

    // A failure is reported per language, never as a half-translated message.
    expect(result.translations.ja).toBeUndefined();
    expect(result.failed.ja?.code).toBe('PROVIDER_UNAVAILABLE');
    // The first part did reach the reader before the failure; nothing claims more.
    expect(seen).toHaveLength(1);
  });
});
