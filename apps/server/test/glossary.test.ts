/**
 * Room glossary tests (T-TR-06, FR-44, Phase 6.2).
 *
 * The provider here translates the product word on purpose: if the glossary leak, the
 * assertion sees the translated word instead of the room's own spelling.
 */

import { describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { SetGlossarySchema, type SessionUser } from '@babelbridge/shared';
import { createMemoryUsageCounter } from '../src/budget/counter.js';
import { createBudgetService } from '../src/budget/service.js';
import { createLogger } from '../src/logger.js';
import { createFakeProvider, type TranslateInput } from '../src/providers/index.js';
import type { TranslationProvider } from '../src/providers/index.js';
import { createGlossaryService, type GlossaryService } from '../src/services/glossary.js';
import { createMemoryStore } from '../src/store/memory.js';
import type { Store } from '../src/store/ports.js';
import { createMemoryTranslationCache } from '../src/translation/cache.js';
import {
  createTranslationService,
  type TranslationService,
} from '../src/translation/service.js';

const logger = createLogger({ level: 'error', sink: () => undefined });

/** What the room pinned, as a careless translator would write it. */
const MANGLED = 'ゼファー';

function termTranslatingProvider(): {
  provider: TranslationProvider;
  calls: TranslateInput[];
} {
  const base = createFakeProvider();
  const calls: TranslateInput[] = [];

  return {
    calls,
    provider: {
      name: base.name,
      supports: base.supports,
      translate: async (input, signal) => {
        calls.push(input);
        const output = await base.translate(input, signal);
        return { ...output, text: output.text.replaceAll('Zephyr', MANGLED) };
      },
      healthCheck: base.healthCheck,
    },
  };
}

type Fixture = {
  store: Store;
  glossary: GlossaryService;
  translation: TranslationService;
  calls: TranslateInput[];
  roomId: string;
  owner: SessionUser;
  member: SessionUser;
  outsider: SessionUser;
};

async function setup(): Promise<Fixture> {
  const store = createMemoryStore();
  const { provider, calls } = termTranslatingProvider();

  const ownerRow = await store.createUser({ displayName: 'Mira', language: 'en' });
  const memberRow = await store.createUser({ displayName: 'Kenji', language: 'ja' });
  const outsiderRow = await store.createUser({ displayName: 'Sam', language: 'de' });

  const room = await store.createRoomWithOwner({
    name: 'Design sync',
    code: 'GLOSS234',
    defaultLanguage: 'en',
    ownerId: ownerRow.id,
  });
  await store.addMember(room.id, memberRow.id, 'member');

  const toSession = (row: typeof ownerRow): SessionUser => ({
    id: row.id,
    displayName: row.displayName,
    language: row.language,
    isGuest: row.isGuest,
  });

  return {
    store,
    glossary: createGlossaryService({ store }),
    translation: createTranslationService({
      provider,
      cache: createMemoryTranslationCache(),
      store,
      // Generous on purpose: cost is not what this file tests.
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
      timeoutMs: 100,
    }),
    calls,
    roomId: room.id,
    owner: toSession(ownerRow),
    member: toSession(memberRow),
    outsider: toSession(outsiderRow),
  };
}

describe('glossary:access', () => {
  it('lets the owner set the list, lets any member read it, and keeps one spelling per word', async () => {
    const fixture = await setup();

    const saved = await fixture.glossary.replace(fixture.owner.id, fixture.roomId, [
      'Zephyr',
      '  Zephyr  ',
      'zephyr',
      'BabelBridge Desktop',
    ]);

    // Trim + case-insensitive de-dupe, alphabetical, first spelling kept.
    expect(saved.terms).toEqual(['BabelBridge Desktop', 'Zephyr']);
    expect(await fixture.glossary.getForMember(fixture.member.id, fixture.roomId)).toEqual({
      terms: ['BabelBridge Desktop', 'Zephyr'],
    });

    // A second save replaces the list: removing a term is a real removal.
    expect((await fixture.glossary.replace(fixture.owner.id, fixture.roomId, ['Zephyr'])).terms).toEqual(
      ['Zephyr'],
    );
    expect((await fixture.store.listGlossaryTerms(fixture.roomId))).toEqual(['Zephyr']);
  });

  it('refuses a member writing, a stranger reading and a stranger writing', async () => {
    const fixture = await setup();

    await expect(
      fixture.glossary.replace(fixture.member.id, fixture.roomId, ['Zephyr']),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    await expect(
      fixture.glossary.getForMember(fixture.outsider.id, fixture.roomId),
    ).rejects.toMatchObject({ code: 'ROOM_NOT_MEMBER' });

    await expect(
      fixture.glossary.replace(fixture.outsider.id, fixture.roomId, ['Zephyr']),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    expect(await fixture.store.listGlossaryTerms(fixture.roomId)).toEqual([]);
  });
});

describe('glossary:schema', () => {
  it('rejects a one-letter term, more than 50 terms and an unknown key', () => {
    expect(SetGlossarySchema.safeParse({ terms: ['Z'] }).success).toBe(false);
    expect(
      SetGlossarySchema.safeParse({ terms: Array.from({ length: 51 }, (_, index) => `term ${index}`) })
        .success,
    ).toBe(false);
    expect(SetGlossarySchema.safeParse({ terms: ['Zephyr'], roomId: 'x' }).success).toBe(false);
    expect(SetGlossarySchema.parse({ terms: ['  Zephyr  '] }).terms).toEqual(['Zephyr']);
  });
});

describe('glossary:translation', () => {
  it('keeps a pinned term exactly as written, even when the provider would translate it', async () => {
    const fixture = await setup();
    const message = await fixture.store.createMessage({
      id: randomUUID(),
      roomId: fixture.roomId,
      authorId: fixture.owner.id,
      clientId: randomUUID(),
      seq: 1,
      text: 'Zephyr ships today',
      detectedSourceLang: null,
    });

    const without = await fixture.translation.translateOne({
      messageId: message.record.id,
      text: 'Zephyr ships today',
      sourceLang: 'en',
      targetLang: 'ja',
    });
    expect(without.text).toContain(MANGLED);

    const withTerms = await fixture.translation.translateOne({
      messageId: message.record.id,
      text: 'Zephyr ships today',
      sourceLang: 'en',
      targetLang: 'ja',
      glossary: ['Zephyr'],
    });
    expect(withTerms.text).toContain('Zephyr');
    expect(withTerms.text).not.toContain(MANGLED);

    // The provider never saw the word: it received a token instead.
    expect(fixture.calls.at(-1)?.text).not.toContain('Zephyr');
  });

  it('treats the same text under a new glossary as a new translation', async () => {
    const fixture = await setup();
    const message = await fixture.store.createMessage({
      id: randomUUID(),
      roomId: fixture.roomId,
      authorId: fixture.owner.id,
      clientId: randomUUID(),
      seq: 1,
      text: 'Zephyr ships today',
      detectedSourceLang: null,
    });
    const input = {
      messageId: message.record.id,
      text: 'Zephyr ships today',
      sourceLang: 'en',
      targetLang: 'ja',
    };

    await fixture.translation.translateOne({ ...input, glossary: ['Zephyr'] });
    // Same text and same terms: the second call is served from the cache.
    await fixture.translation.translateOne({ ...input, glossary: ['Zephyr'] });
    expect(fixture.calls).toHaveLength(1);

    // A different list is a different result, so it must not reuse that entry.
    await fixture.translation.translateOne({ ...input, glossary: ['Zephyr', 'Desktop'] });
    expect(fixture.calls).toHaveLength(2);
  });

  it('applies the room list during a fan-out, and the stored translation keeps the term', async () => {
    const fixture = await setup();
    await fixture.glossary.replace(fixture.owner.id, fixture.roomId, ['Zephyr']);
    const message = await fixture.store.createMessage({
      id: randomUUID(),
      roomId: fixture.roomId,
      authorId: fixture.owner.id,
      clientId: randomUUID(),
      seq: 1,
      text: 'Zephyr ships today',
      detectedSourceLang: null,
    });

    const result = await fixture.translation.translateForRoom({
      messageId: message.record.id,
      text: 'Zephyr ships today',
      sourceLang: 'en',
      roomId: fixture.roomId,
      authorId: fixture.owner.id,
      authorIsGuest: true,
    });

    expect(result.translations.ja?.text).toContain('Zephyr');
    const stored = await fixture.store.listTranslations([message.record.id], 'ja');
    expect(stored.get(message.record.id)?.text).toContain('Zephyr');
  });
});
