/**
 * Translation pipeline tests (T-TR-01…05, FR-24…27).
 *
 * The provider is a counting wrapper around the shipped fake, because "how many calls"
 * is the assertion that proves the cost model — not the text.
 */

import { describe, expect, it } from 'vitest';
import type { SessionUser } from '@babelbridge/shared';
import { createMemoryUsageCounter } from '../src/budget/counter.js';
import { createBudgetService, type BudgetLimits, type BudgetService } from '../src/budget/service.js';
import { createLogger } from '../src/logger.js';
import {
  createFakeProvider,
  type TranslateInput,
  type TranslationProvider,
} from '../src/providers/index.js';
import { createMessageService, type MessageService } from '../src/services/messages.js';
import {
  createMemoryIdempotency,
  createMemorySequence,
  createMemoryStore,
} from '../src/store/memory.js';
import type { Store } from '../src/store/ports.js';
import { createMemoryTranslationCache } from '../src/translation/cache.js';
import {
  createTranslationService,
  resolveFanoutTargets,
  type TranslationService,
} from '../src/translation/service.js';

const logger = createLogger({ level: 'error', sink: () => undefined });

type ProviderBehaviour = {
  readonly fail?: '5xx';
  readonly hang?: boolean;
  readonly unsupported?: readonly string[];
};

function countingProvider(behaviour: ProviderBehaviour = {}): {
  provider: TranslationProvider;
  calls: TranslateInput[];
} {
  const base = createFakeProvider();
  const calls: TranslateInput[] = [];

  const provider: TranslationProvider = {
    name: base.name,
    supports: (languageCode) =>
      behaviour.unsupported?.includes(languageCode) === true
        ? false
        : base.supports(languageCode),
    translate: async (input, signal) => {
      calls.push(input);
      if (behaviour.hang === true) {
        // Deliberately ignores the abort signal and never settles: this exercises the
        // service's own deadline. A well-behaved adapter rejects on abort, but a
        // black-holed connection may not, and the caller still must not hang (G7).
        void signal;
        await new Promise<void>(() => undefined);
      }
      if (behaviour.fail === '5xx') throw new Error('upstream 500');
      return base.translate(input, signal);
    },
    healthCheck: base.healthCheck,
  };

  return { provider, calls };
}

type Fixture = {
  store: Store;
  messages: MessageService;
  translation: TranslationService;
  budget: BudgetService;
  roomId: string;
  users: SessionUser[];
  calls: TranslateInput[];
};

/** The author pays, so every fan-out needs to know who sent the message. */
function authorOf(fixture: Fixture): { authorId: string; authorIsGuest: boolean } {
  const author = fixture.users[0];
  if (author === undefined) throw new Error('fixture has no author');
  return { authorId: author.id, authorIsGuest: author.isGuest };
}

async function setup(
  languages: readonly string[],
  behaviour: ProviderBehaviour = {},
  maxFanoutLangs = 5,
  budgetLimits: Partial<BudgetLimits> = {},
): Promise<Fixture> {
  const store = createMemoryStore();
  const { provider, calls } = countingProvider(behaviour);
  // Generous by default so budget tests have to opt in to a cap they can hit.
  const budget = createBudgetService({
    counter: createMemoryUsageCounter(),
    limits: {
      guestMonthlyChars: 1_000_000,
      userMonthlyChars: 1_000_000,
      globalDailyChars: 1_000_000,
      ...budgetLimits,
    },
    logger,
  });

  const users: SessionUser[] = [];
  for (const [index, language] of languages.entries()) {
    const row = await store.createUser({ displayName: `User ${index}`, language });
    users.push({
      id: row.id,
      displayName: row.displayName,
      language: row.language,
      isGuest: row.isGuest,
    });
  }

  const owner = users[0];
  if (owner === undefined) throw new Error('setup needs at least one user');

  const room = await store.createRoomWithOwner({
    name: 'Design sync',
    code: 'ROOM2345',
    defaultLanguage: owner.language,
    ownerId: owner.id,
  });
  for (const user of users.slice(1)) await store.addMember(room.id, user.id, 'member');

  return {
    store,
    messages: createMessageService({
      store,
      sequence: createMemorySequence(),
      idempotency: createMemoryIdempotency(),
      logger,
    }),
    translation: createTranslationService({
      provider,
      cache: createMemoryTranslationCache(),
      store,
      budget,
      logger,
      maxFanoutLangs,
      // Short deadline keeps the timeout test fast; production uses 2 500 ms.
      timeoutMs: 100,
    }),
    budget,
    roomId: room.id,
    users,
    calls,
  };
}

async function seedMessage(fixture: Fixture, text: string): Promise<{ id: string; text: string }> {
  const author = fixture.users[0];
  if (author === undefined) throw new Error('fixture has no author');
  const outcome = await fixture.messages.send(author, {
    clientId: crypto.randomUUID(),
    roomId: fixture.roomId,
    text,
  });
  return { id: outcome.messageId, text };
}

describe('resolveFanoutTargets', () => {
  it('drops the source language and duplicates', () => {
    const targets = resolveFanoutTargets({
      readers: [{ language: 'pt-BR' }, { language: 'ja' }, { language: 'ja' }, { language: 'de' }],
      sourceLang: 'pt-BR',
      maxLangs: 5,
    });

    expect(targets).toEqual(['ja', 'de']);
  });

  it('caps the fan-out and prefers languages with more readers', () => {
    const targets = resolveFanoutTargets({
      readers: [
        { language: 'de' },
        { language: 'ja' },
        { language: 'ja' },
        { language: 'fr' },
        { language: 'ko' },
        { language: 'it' },
        { language: 'ru' },
      ],
      sourceLang: 'pt-BR',
      maxLangs: 3,
    });

    expect(targets).toEqual(['ja', 'de', 'fr']);
  });

  it('ignores languages outside the shared table', () => {
    expect(
      resolveFanoutTargets({
        readers: [{ language: 'xx' }, { language: 'ja' }],
        sourceLang: 'pt-BR',
        maxLangs: 5,
      }),
    ).toEqual(['ja']);
  });
});

describe('same-language short-circuit', () => {
  /** T-TR-03 / FR-26 */
  it('makes zero provider calls when every reader shares the source language', async () => {
    const fixture = await setup(['pt-BR', 'pt-BR', 'pt-BR']);
    const message = await seedMessage(fixture, 'Bom dia');

    const result = await fixture.translation.translateForRoom({
      messageId: message.id,
      text: message.text,
      sourceLang: 'pt-BR',
      roomId: fixture.roomId,
      ...authorOf(fixture),
    });

    expect(result.translations).toEqual({});
    expect(result.failed).toEqual({});
    expect(fixture.calls).toHaveLength(0);
  });

  it('reports status "same" and copies the original text', async () => {
    const fixture = await setup(['pt-BR', 'ja']);
    const message = await seedMessage(fixture, 'Bom dia');

    const result = await fixture.translation.translateOne({
      messageId: message.id,
      text: message.text,
      sourceLang: 'pt-BR',
      targetLang: 'pt-BR',
    });

    expect(result).toEqual({ text: 'Bom dia', status: 'same' });
    expect(fixture.calls).toHaveLength(0);
  });
});

describe('fan-out cost', () => {
  /** T-TR-01 / FR-24 */
  it('calls the provider once per distinct reader language, not per member', async () => {
    const fixture = await setup(['pt-BR', 'ja', 'ja', 'ja', 'de']);
    const message = await seedMessage(fixture, 'Bom dia! A reunião é às 10h.');

    const result = await fixture.translation.translateForRoom({
      messageId: message.id,
      text: message.text,
      sourceLang: 'pt-BR',
      roomId: fixture.roomId,
      ...authorOf(fixture),
    });

    expect(fixture.calls.map((call) => call.targetLang).sort()).toEqual(['de', 'ja']);
    expect(Object.keys(result.translations).sort()).toEqual(['de', 'ja']);
    expect(result.translations.ja?.text).toBe(`[ja] ${message.text}`);
    expect(result.translations.ja?.status).toBe('translated');
    expect(result.translations.ja?.provider).toBe('fake');
  });

  it('never exceeds MAX_FANOUT_LANGS provider calls', async () => {
    const fixture = await setup(['pt-BR', 'ja', 'de', 'fr', 'ko', 'it', 'ru'], {}, 5);
    const message = await seedMessage(fixture, 'hello');

    await fixture.translation.translateForRoom({
      messageId: message.id,
      text: message.text,
      sourceLang: 'pt-BR',
      roomId: fixture.roomId,
      ...authorOf(fixture),
    });

    expect(fixture.calls).toHaveLength(5);
  });

  it('does not call the provider for an unsupported target', async () => {
    const fixture = await setup(['pt-BR', 'ja'], { unsupported: ['ja'] });
    const message = await seedMessage(fixture, 'hello');

    const result = await fixture.translation.translateForRoom({
      messageId: message.id,
      text: message.text,
      sourceLang: 'pt-BR',
      roomId: fixture.roomId,
      ...authorOf(fixture),
    });

    expect(fixture.calls).toHaveLength(0);
    expect(result.failed.ja?.code).toBe('TRANSLATION_FAILED');
  });
});

describe('content-hash cache', () => {
  /** T-TR-02 / FR-25 */
  it('serves an identical (provider, src, tgt, text) without a second call', async () => {
    const fixture = await setup(['pt-BR', 'ja']);
    const first = await seedMessage(fixture, 'Bom dia');
    const second = await seedMessage(fixture, 'Bom dia');

    const a = await fixture.translation.translateForRoom({
      messageId: first.id,
      text: first.text,
      sourceLang: 'pt-BR',
      roomId: fixture.roomId,
      ...authorOf(fixture),
    });
    const b = await fixture.translation.translateForRoom({
      messageId: second.id,
      text: second.text,
      sourceLang: 'pt-BR',
      roomId: fixture.roomId,
      ...authorOf(fixture),
    });

    expect(fixture.calls).toHaveLength(1);
    expect(a.translations.ja?.status).toBe('translated');
    expect(b.translations.ja?.status).toBe('cached');
    expect(b.translations.ja?.text).toBe(a.translations.ja?.text);
  });

  it('still writes history for a cache hit on a different message', async () => {
    const fixture = await setup(['pt-BR', 'ja']);
    const first = await seedMessage(fixture, 'Bom dia');
    const second = await seedMessage(fixture, 'Bom dia');

    for (const message of [first, second]) {
      await fixture.translation.translateForRoom({
        messageId: message.id,
        text: message.text,
        sourceLang: 'pt-BR',
        roomId: fixture.roomId,
        ...authorOf(fixture),
      });
    }

    const reader = fixture.users[1];
    if (reader === undefined) throw new Error('missing reader');
    const page = await fixture.messages.history(reader.id, fixture.roomId, {
      limit: 50,
      readerLanguage: 'ja',
    });

    expect(page.messages).toHaveLength(2);
    expect(page.messages.every((message) => message.translations.ja?.status === 'translated')).toBe(
      true,
    );
  });
});

describe('failure handling', () => {
  /** T-TR-05 / FR-19 — no negative caching */
  it('reports a provider error per language and retries on the next attempt', async () => {
    const fixture = await setup(['pt-BR', 'ja'], { fail: '5xx' });
    const message = await seedMessage(fixture, 'Bom dia');

    const first = await fixture.translation.translateForRoom({
      messageId: message.id,
      text: message.text,
      sourceLang: 'pt-BR',
      roomId: fixture.roomId,
      ...authorOf(fixture),
    });
    expect(first.translations).toEqual({});
    expect(first.failed.ja?.code).toBe('PROVIDER_UNAVAILABLE');

    await fixture.translation.translateForRoom({
      messageId: message.id,
      text: message.text,
      sourceLang: 'pt-BR',
      roomId: fixture.roomId,
      ...authorOf(fixture),
    });

    // A failure is never cached: the provider is asked again.
    expect(fixture.calls).toHaveLength(2);
  });

  it('enforces the provider deadline', async () => {
    const fixture = await setup(['pt-BR', 'ja'], { hang: true });
    const message = await seedMessage(fixture, 'Bom dia');

    const result = await fixture.translation.translateForRoom({
      messageId: message.id,
      text: message.text,
      sourceLang: 'pt-BR',
      roomId: fixture.roomId,
      ...authorOf(fixture),
    });

    expect(result.failed.ja?.code).toBe('PROVIDER_TIMEOUT');
    expect(result.translations).toEqual({});
  });

  it('never throws out of the fan-out, whatever the provider does', async () => {
    const fixture = await setup(['pt-BR', 'ja', 'de'], { fail: '5xx' });
    const message = await seedMessage(fixture, 'Bom dia');

    await expect(
      fixture.translation.translateForRoom({
        messageId: message.id,
        text: message.text,
        sourceLang: 'pt-BR',
        roomId: fixture.roomId,
        ...authorOf(fixture),
      }),
    ).resolves.toBeDefined();
  });
});

describe('history carries only the reader language', () => {
  it('returns the ja translation to a ja reader and nothing to a pt-BR reader', async () => {
    const fixture = await setup(['pt-BR', 'ja']);
    const message = await seedMessage(fixture, 'Bom dia');

    await fixture.translation.translateForRoom({
      messageId: message.id,
      text: message.text,
      sourceLang: 'pt-BR',
      roomId: fixture.roomId,
      ...authorOf(fixture),
    });

    const reader = fixture.users[1];
    const author = fixture.users[0];
    if (reader === undefined || author === undefined) throw new Error('missing users');

    const forReader = await fixture.messages.history(reader.id, fixture.roomId, {
      limit: 50,
      readerLanguage: 'ja',
    });
    const forAuthor = await fixture.messages.history(author.id, fixture.roomId, {
      limit: 50,
      readerLanguage: 'pt-BR',
    });

    expect(forReader.messages[0]?.translations).toEqual({
      ja: { text: `[ja] ${message.text}`, status: 'translated', provider: 'fake' },
    });
    expect(forReader.messages[0]?.text).toBe(message.text);
    expect(forAuthor.messages[0]?.translations).toEqual({});
  });
});

describe('budget degradation', () => {
  /** FR-28 / 05-SECURITY C-15 — the cap never fails a message. */
  it('delivers the original as budget_exhausted and makes no provider call', async () => {
    const fixture = await setup(['pt-BR', 'ja'], {}, 5, { guestMonthlyChars: 3 });
    const message = await seedMessage(fixture, 'Bom dia');

    const result = await fixture.translation.translateForRoom({
      messageId: message.id,
      text: message.text,
      sourceLang: 'pt-BR',
      roomId: fixture.roomId,
      ...authorOf(fixture),
    });

    expect(fixture.calls).toHaveLength(0);
    expect(result.translations.ja).toEqual({ text: message.text, status: 'budget_exhausted' });
    // Degrading is not a failure: nothing lands in `failed`, so nothing shows an error.
    expect(result.failed).toEqual({});
  });

  it('keeps serving cache hits after the cap is reached', async () => {
    // 8 characters with an 8-character cap: the first message spends the whole budget.
    const fixture = await setup(['pt-BR', 'ja'], {}, 5, { guestMonthlyChars: 8 });
    const first = await seedMessage(fixture, 'Bom dia!');
    const second = await seedMessage(fixture, 'Bom dia!');

    const a = await fixture.translation.translateForRoom({
      messageId: first.id,
      text: first.text,
      sourceLang: 'pt-BR',
      roomId: fixture.roomId,
      ...authorOf(fixture),
    });
    const b = await fixture.translation.translateForRoom({
      messageId: second.id,
      text: second.text,
      sourceLang: 'pt-BR',
      roomId: fixture.roomId,
      ...authorOf(fixture),
    });

    expect(a.translations.ja?.status).toBe('translated');
    // A hit bills nothing, so a spent budget must not hide it (FR-25 comes first).
    expect(b.translations.ja?.status).toBe('cached');
    expect(fixture.calls).toHaveLength(1);
  });

  it('charges fresh calls only, once per language', async () => {
    const fixture = await setup(['pt-BR', 'ja', 'de']);
    const first = await seedMessage(fixture, 'Bom dia');
    const second = await seedMessage(fixture, 'Bom dia');

    for (const message of [first, second]) {
      await fixture.translation.translateForRoom({
        messageId: message.id,
        text: message.text,
        sourceLang: 'pt-BR',
        roomId: fixture.roomId,
        ...authorOf(fixture),
      });
    }

    const author = fixture.users[0];
    if (author === undefined) throw new Error('missing author');

    // Ten characters × two target languages; the second message was a cache hit.
    await expect(
      fixture.budget.usage({ userId: author.id, isGuest: author.isGuest }),
    ).resolves.toMatchObject({ monthUsedChars: 14 });
  });

  it('reports a usage warning once the spend crosses 80 %', async () => {
    // 8 of 10 characters is exactly 80 %.
    const fixture = await setup(['pt-BR', 'ja'], {}, 5, { guestMonthlyChars: 10 });
    const first = await seedMessage(fixture, 'Bom dia!');
    const second = await seedMessage(fixture, 'Bom dia!');

    const a = await fixture.translation.translateForRoom({
      messageId: first.id,
      text: first.text,
      sourceLang: 'pt-BR',
      roomId: fixture.roomId,
      ...authorOf(fixture),
    });
    const b = await fixture.translation.translateForRoom({
      messageId: second.id,
      text: second.text,
      sourceLang: 'pt-BR',
      roomId: fixture.roomId,
      ...authorOf(fixture),
    });

    expect(a.warning).toMatchObject({ scope: 'user', usedChars: 8, capChars: 10 });
    // One warning per user per hour, so the follow-up is silent.
    expect(b.warning).toBeNull();
  });
});
