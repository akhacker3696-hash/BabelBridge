/**
 * Log-redaction canary (docs/04 task 4.5, 05-SECURITY C-11, T-06).
 *
 * One sentinel string is pushed through every path that touches message content or a
 * credential, with a logger that captures lines instead of writing them. Passing here
 * means the logs carry shapes and lengths, never the author's text and never a key.
 *
 * The translation assertion is deliberate: the fake provider echoes the text, so if the
 * sentinel is missing from the result the pipeline never carried it and the canary proved
 * nothing.
 */

import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { SessionUser } from '@babelbridge/shared';
import { createMemoryUsageCounter } from '../src/budget/counter.js';
import { createBudgetService } from '../src/budget/service.js';
import { createLogger, type LogLevel, type Logger } from '../src/logger.js';
import { createFakeProvider } from '../src/providers/index.js';
import { createMessageService } from '../src/services/messages.js';
import {
  createMemoryIdempotency,
  createMemorySequence,
  createMemoryStore,
} from '../src/store/memory.js';
import { createMemoryTranslationCache } from '../src/translation/cache.js';
import { createTranslationService } from '../src/translation/service.js';

const SENTINEL = 'SENTINEL-LEAK-CANARY-9931';

function capturingLogger(level: LogLevel = 'debug'): {
  logger: Logger;
  lines: string[];
  dump: () => string;
} {
  const lines: string[] = [];
  const logger = createLogger({
    level,
    base: { app: 'canary' },
    sink: (line) => lines.push(line),
  });
  return { logger, lines, dump: () => lines.join('\n') };
}

describe('logger redaction (C-11)', () => {
  it('drops credential-shaped fields at any depth', () => {
    const capture = capturingLogger();

    capture.logger.info('canary.credentials', {
      authorization: `Bearer ${SENTINEL}`,
      cookie: SENTINEL,
      apiKey: SENTINEL,
      DEEPL_API_KEY: SENTINEL,
      password: SENTINEL,
      headers: { 'x-api-key': SENTINEL, authorization: SENTINEL },
      provider: { token: SENTINEL, detail: 'unreachable' },
    });

    expect(capture.lines).toHaveLength(1);
    expect(capture.dump()).not.toContain(SENTINEL);
    expect(capture.dump()).toContain('[redacted]');
  });

  it('keeps the length of a content field, never its text', () => {
    const capture = capturingLogger();

    capture.logger.warn('canary.content', {
      text: SENTINEL,
      translatedText: SENTINEL,
      original: SENTINEL,
      body: SENTINEL,
    });

    const line = capture.dump();
    expect(line).not.toContain(SENTINEL);
    expect(line).toContain(`[redacted ${SENTINEL.length} chars]`);
  });

  it('redacts fields inherited through child()', () => {
    const capture = capturingLogger();
    const child = capture.logger.child({
      authorization: SENTINEL,
      translatedText: SENTINEL,
      roomId: 'room-1',
    });

    child.error('canary.child', { code: 'X' });

    expect(capture.dump()).not.toContain(SENTINEL);
    expect(capture.dump()).toContain('room-1');
  });
});

describe('message and translation paths', () => {
  it('never writes the message text it is sending or translating', async () => {
    const capture = capturingLogger();
    const store = createMemoryStore();
    const text = `Hello ${SENTINEL}, how are you?`;

    const authorRow = await store.createUser({ displayName: 'Canary', language: 'en' });
    const readerRow = await store.createUser({ displayName: 'Reader', language: 'ja' });
    const author: SessionUser = {
      id: authorRow.id,
      displayName: authorRow.displayName,
      language: authorRow.language,
      isGuest: authorRow.isGuest,
    };
    const room = await store.createRoomWithOwner({
      name: 'Canary room',
      code: 'CANARY23',
      defaultLanguage: author.language,
      ownerId: author.id,
    });
    await store.addMember(room.id, readerRow.id, 'member');

    const messages = createMessageService({
      store,
      sequence: createMemorySequence(),
      idempotency: createMemoryIdempotency(),
      logger: capture.logger,
    });
    const budget = createBudgetService({
      counter: createMemoryUsageCounter(),
      limits: {
        guestMonthlyChars: 1_000_000,
        userMonthlyChars: 1_000_000,
        globalDailyChars: 1_000_000,
      },
      logger: capture.logger,
    });
    const translation = createTranslationService({
      provider: createFakeProvider(),
      cache: createMemoryTranslationCache(),
      store,
      budget,
      logger: capture.logger,
      maxFanoutLangs: 5,
    });

    const sent = await messages.send(author, {
      clientId: randomUUID(),
      roomId: room.id,
      text,
    });
    const result = await translation.translateForRoom({
      messageId: sent.messageId,
      text,
      sourceLang: 'en',
      roomId: room.id,
      authorId: author.id,
      authorIsGuest: author.isGuest,
    });

    // The canary must have travelled: the fake echoes the text it was given.
    expect(result.translations.ja?.text).toContain(SENTINEL);

    const log = capture.dump();
    expect(log).not.toContain(SENTINEL);
    expect(log).toContain('message.persisted');
    expect(log).toContain('translation.resolved');
    expect(log).toContain('textLength');
  });
});
