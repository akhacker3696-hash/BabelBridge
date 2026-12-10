/**
 * FR-29 / T-TR-06 — code, URLs, @mentions and numbers must survive translation.
 *
 * The important assertions are the ones about what the *provider* receives: masking is
 * only real if the spans never reach it. Restoration is checked too, because a damaged
 * token must fail the translation rather than corrupt the author's text.
 */

import { AppError } from '@babelbridge/shared';
import { describe, expect, it } from 'vitest';
import { createMemoryUsageCounter } from '../src/budget/counter.js';
import { createBudgetService } from '../src/budget/service.js';
import { createLogger } from '../src/logger.js';
import {
  createFakeProvider,
  type TranslateInput,
  type TranslationProvider,
} from '../src/providers/index.js';
import { createMemoryStore } from '../src/store/memory.js';
import { createMemoryTranslationCache } from '../src/translation/cache.js';
import { maskPreserved } from '../src/translation/preserve.js';
import { createTranslationService } from '../src/translation/service.js';

const logger = createLogger({ level: 'error', sink: () => undefined });

function build(provider: TranslationProvider) {
  const service = createTranslationService({
    provider,
    cache: createMemoryTranslationCache(),
    store: createMemoryStore(),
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
  });
  return service;
}

/** Records what the provider actually received, which is the point of FR-29. */
function recordingProvider(): { provider: TranslationProvider; calls: TranslateInput[] } {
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

function translate(service: ReturnType<typeof build>, text: string) {
  return service.translateOne({
    messageId: 'msg_preserve',
    text,
    sourceLang: 'en',
    targetLang: 'ja',
  });
}

describe('maskPreserved', () => {
  it('round-trips every preserved kind without changing a character', () => {
    const text = 'Run `npm run dev` after 10:30 — see https://example.com/a?b=1 and ping @mira_2.';
    const masked = maskPreserved(text);

    expect(masked.tokens).toHaveLength(4);
    // Nothing preserved reaches the provider in readable form.
    expect(masked.masked).not.toContain('npm run dev');
    expect(masked.masked).not.toContain('example.com');
    expect(masked.masked).not.toContain('@mira_2');
    expect(masked.masked).not.toContain('10:30');
    expect(masked.restore(masked.masked)).toBe(text);
  });

  it('leaves text with nothing to preserve untouched', () => {
    const masked = maskPreserved('Bom dia, tudo bem?');
    expect(masked.tokens).toEqual([]);
    expect(masked.masked).toBe('Bom dia, tudo bem?');
  });

  it('switches delimiters when the author already typed them', () => {
    const text = 'Keep {{this}} and `npm run dev`';
    const masked = maskPreserved(text);

    expect(masked.tokens).toEqual(['`npm run dev`']);
    expect(masked.masked).toContain('{{this}}');
    expect(masked.restore(masked.masked)).toBe(text);
  });

  it('rejects a provider output that lost a token', () => {
    const masked = maskPreserved('Run `npm run dev`');
    expect(() => masked.restore('Führe es aus')).toThrow(/preserved segment/);
  });

  it('rejects a provider output that duplicated a token', () => {
    const masked = maskPreserved('Run `npm run dev`');
    const token = masked.masked.slice(masked.masked.indexOf('{{'), masked.masked.length);
    expect(() => masked.restore(`${masked.masked} ${token}`)).toThrow(/preserved segment/);
  });
});

describe('translation preserves what machines rewrite', () => {
  it('keeps inline code byte-identical and hides it from the provider', async () => {
    const { provider, calls } = recordingProvider();
    const service = build(provider);

    const result = await translate(service, 'Use `npm run dev` now.');

    expect(result.text).toBe('[ja] Use `npm run dev` now.');
    expect(calls[0]?.text).toBe('Use {{0}} now.');
  });

  it('keeps a fenced code block, newlines included', async () => {
    const { provider, calls } = recordingProvider();
    const service = build(provider);
    const text = 'Plan:\n```\nnpm run dev\nnpm test\n```\nthanks';

    const result = await translate(service, text);

    expect(result.text).toBe(`[ja] ${text}`);
    expect(calls[0]?.text).not.toContain('npm test');
  });

  it('keeps URLs and @mentions', async () => {
    const { provider } = recordingProvider();
    const service = build(provider);

    const result = await translate(service, 'See https://example.com/a?b=1 and ping @mira_2');

    expect(result.text).toBe('[ja] See https://example.com/a?b=1 and ping @mira_2');
  });

  it('keeps numbers, times and ranges unchanged, without swallowing punctuation', async () => {
    const { provider, calls } = recordingProvider();
    const service = build(provider);

    const result = await translate(service, 'Meet at 10:30, ship 3 of 12 items, version 1.2.3.');

    expect(result.text).toBe('[ja] Meet at 10:30, ship 3 of 12 items, version 1.2.3.');
    // The provider sees no digits at all, and the sentence's own punctuation stays out.
    expect(calls[0]?.text).toBe('Meet at {{0}}, ship {{1}} of {{2}} items, version {{3}}.');
  });

  it('serves the restored text from cache on a repeat', async () => {
    const { provider, calls } = recordingProvider();
    const service = build(provider);

    const first = await translate(service, 'Run `npm test`');
    const second = await translate(service, 'Run `npm test`');

    expect(first.text).toBe('[ja] Run `npm test`');
    expect(second).toMatchObject({ text: '[ja] Run `npm test`', status: 'cached' });
    expect(calls).toHaveLength(1);
  });

  it('fails the language when the provider destroys a token, so the original is shown', async () => {
    const base = createFakeProvider();
    const service = build({
      name: base.name,
      supports: base.supports,
      translate: async () => ({
        text: 'kein code mehr',
        detectedSourceLang: 'en',
        provider: base.name,
        billedChars: 14,
      }),
      healthCheck: base.healthCheck,
    });

    const caught = await translate(service, 'Run `npm run dev`').catch((error: unknown) => error);

    expect(caught).toBeInstanceOf(AppError);
    expect((caught as AppError).code).toBe('TRANSLATION_FAILED');
  });
});
