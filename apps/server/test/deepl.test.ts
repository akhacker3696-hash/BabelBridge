/**
 * DeepL adapter tests (docs/04 task 2.1, FR-23, FR-27).
 *
 * No test touches the network: `fetch` is injected, so these assert the *wire* — host
 * from the key suffix, body shape, code mapping — and that vendor failures become our
 * error codes (02-RULES §8, 05-SECURITY C-10, C-16).
 */

import { AppError } from '@babelbridge/shared';
import { describe, expect, it } from 'vitest';
import {
  canonicalFromDeepL,
  createDeepLProvider,
  resolveDeepLApiUrl,
  type FetchLike,
} from '../src/providers/deepl.js';

const FREE_KEY = '12345678-1234-1234-1234-123456789012:fx';
const PAID_KEY = '12345678-1234-1234-1234-123456789012';

type Captured = {
  readonly url: string;
  readonly init: RequestInit;
};

function stubFetch(respond: (url: string) => Response | Promise<Response>): {
  fetchImpl: FetchLike;
  calls: Captured[];
} {
  const calls: Captured[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({ url, init });
    return respond(url);
  };
  return { fetchImpl, calls };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

async function errorOf(promise: Promise<unknown>): Promise<AppError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof AppError) return error;
    throw error;
  }
  throw new Error('expected the call to reject');
}

describe('resolveDeepLApiUrl', () => {
  it('sends a free (":fx") key to the free host', () => {
    expect(resolveDeepLApiUrl(FREE_KEY, 'https://api.deepl.com')).toBe(
      'https://api-free.deepl.com',
    );
  });

  it('moves a paid key off the free example default', () => {
    expect(resolveDeepLApiUrl(PAID_KEY, 'https://api-free.deepl.com')).toBe(
      'https://api.deepl.com',
    );
  });

  it('keeps an explicitly configured host', () => {
    expect(resolveDeepLApiUrl(PAID_KEY, 'https://deepl.internal.example')).toBe(
      'https://deepl.internal.example',
    );
  });
});

describe('canonicalFromDeepL', () => {
  it('maps vendor codes back to ours, region included', () => {
    expect(canonicalFromDeepL('PT')).toBe('pt-BR');
    expect(canonicalFromDeepL('pt-br')).toBe('pt-BR');
    expect(canonicalFromDeepL('JA')).toBe('ja');
  });

  it('falls back to the base language for regional forms', () => {
    expect(canonicalFromDeepL('EN-US')).toBe('en');
  });

  it('returns undefined for a code we do not know', () => {
    expect(canonicalFromDeepL('XX')).toBeUndefined();
  });
});

describe('createDeepLProvider', () => {
  it('reports only the languages DeepL can serve', () => {
    const { fetchImpl } = stubFetch(() => jsonResponse({}));
    const provider = createDeepLProvider({ apiKey: FREE_KEY, apiUrl: '', fetchImpl });
    expect(provider.supports('ja')).toBe(true);
    // The table marks Hindi as DeepL-unsupported, and `supports` is the runtime gate.
    expect(provider.supports('hi')).toBe(false);
    expect(provider.supports('xx')).toBe(false);
  });

  it('posts one text, a mapped target and the mapped source', async () => {
    const { fetchImpl, calls } = stubFetch(() =>
      jsonResponse({ translations: [{ detected_source_language: 'PT', text: 'Olá' }] }),
    );
    const provider = createDeepLProvider({ apiKey: FREE_KEY, apiUrl: '', fetchImpl });

    const output = await provider.translate(
      { text: 'Hello', sourceLang: 'en', targetLang: 'pt-BR' },
      new AbortController().signal,
    );

    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call?.url).toBe('https://api-free.deepl.com/v2/translate');
    const headers = call?.init.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`DeepL-Auth-Key ${FREE_KEY}`);
    const body = JSON.parse(String(call?.init.body)) as Record<string, unknown>;
    expect(body).toEqual({
      text: ['Hello'],
      target_lang: 'PT-BR',
      preserve_formatting: true,
      source_lang: 'EN',
    });

    expect(output).toEqual({
      text: 'Olá',
      detectedSourceLang: 'pt-BR',
      provider: 'deepl',
      billedChars: 5,
    });
  });

  it('omits source_lang when DeepL cannot accept that source', async () => {
    const { fetchImpl, calls } = stubFetch(() =>
      jsonResponse({ translations: [{ detected_source_language: 'HI', text: 'Hallo' }] }),
    );
    const provider = createDeepLProvider({ apiKey: FREE_KEY, apiUrl: '', fetchImpl });

    await provider.translate(
      { text: 'नमस्ते', sourceLang: 'hi', targetLang: 'de' },
      new AbortController().signal,
    );

    const body = JSON.parse(String(calls[0]?.init.body)) as Record<string, unknown>;
    expect(body.source_lang).toBeUndefined();
    expect(body.target_lang).toBe('DE');
  });

  it('refuses an unsupported target before any network call', async () => {
    const { fetchImpl, calls } = stubFetch(() => jsonResponse({ translations: [] }));
    const provider = createDeepLProvider({ apiKey: FREE_KEY, apiUrl: '', fetchImpl });

    const error = await errorOf(
      provider.translate(
        { text: 'Hello', sourceLang: 'en', targetLang: 'hi' },
        new AbortController().signal,
      ),
    );

    expect(error.code).toBe('TRANSLATION_FAILED');
    expect(calls).toHaveLength(0);
  });

  it.each([
    [429, 'PROVIDER_RATE_LIMITED'],
    [456, 'PROVIDER_QUOTA_EXCEEDED'],
    [403, 'PROVIDER_UNAVAILABLE'],
    [500, 'PROVIDER_UNAVAILABLE'],
    [400, 'TRANSLATION_FAILED'],
  ])('maps HTTP %i to %s', async (status, code) => {
    const { fetchImpl } = stubFetch(() => new Response('upstream detail', { status }));
    const provider = createDeepLProvider({ apiKey: FREE_KEY, apiUrl: '', fetchImpl });

    const error = await errorOf(
      provider.translate(
        { text: 'Hello', sourceLang: 'en', targetLang: 'de' },
        new AbortController().signal,
      ),
    );

    expect(error.code).toBe(code);
    // The vendor body never becomes our message (05-SECURITY C-10).
    expect(error.message).not.toContain('upstream detail');
  });

  it('treats a malformed body as an outage, not a crash', async () => {
    const { fetchImpl } = stubFetch(() => new Response('not json', { status: 200 }));
    const provider = createDeepLProvider({ apiKey: FREE_KEY, apiUrl: '', fetchImpl });

    const error = await errorOf(
      provider.translate(
        { text: 'Hello', sourceLang: 'en', targetLang: 'de' },
        new AbortController().signal,
      ),
    );

    expect(error.code).toBe('PROVIDER_UNAVAILABLE');
  });

  it('rejects an unexpected response shape', async () => {
    const { fetchImpl } = stubFetch(() => jsonResponse({ translations: [{ text: 1 }] }));
    const provider = createDeepLProvider({ apiKey: FREE_KEY, apiUrl: '', fetchImpl });

    const error = await errorOf(
      provider.translate(
        { text: 'Hello', sourceLang: 'en', targetLang: 'de' },
        new AbortController().signal,
      ),
    );

    expect(error.code).toBe('PROVIDER_UNAVAILABLE');
  });

  it('caps an oversized response', async () => {
    const huge = 'x'.repeat(1_000_001);
    const { fetchImpl } = stubFetch(() =>
      jsonResponse({ translations: [{ detected_source_language: 'EN', text: huge }] }),
    );
    const provider = createDeepLProvider({ apiKey: FREE_KEY, apiUrl: '', fetchImpl });

    const error = await errorOf(
      provider.translate(
        { text: 'Hello', sourceLang: 'en', targetLang: 'de' },
        new AbortController().signal,
      ),
    );

    expect(error.code).toBe('PROVIDER_UNAVAILABLE');
  });

  it('maps a transport failure and an abort to the right codes', async () => {
    const offline = createDeepLProvider({
      apiKey: FREE_KEY,
      apiUrl: '',
      fetchImpl: async () => {
        throw new TypeError('fetch failed');
      },
    });
    expect(
      (
        await errorOf(
          offline.translate(
            { text: 'Hello', sourceLang: 'en', targetLang: 'de' },
            new AbortController().signal,
          ),
        )
      ).code,
    ).toBe('PROVIDER_UNAVAILABLE');

    const aborted = createDeepLProvider({
      apiKey: FREE_KEY,
      apiUrl: '',
      fetchImpl: async () => {
        const error = new Error('aborted');
        error.name = 'AbortError';
        throw error;
      },
    });
    expect(
      (
        await errorOf(
          aborted.translate(
            { text: 'Hello', sourceLang: 'en', targetLang: 'de' },
            new AbortController().signal,
          ),
        )
      ).code,
    ).toBe('PROVIDER_TIMEOUT');
  });

  it('reports usage on the health check and keeps the key out of the detail', async () => {
    const { fetchImpl, calls } = stubFetch(() =>
      jsonResponse({ character_count: 1200, character_limit: 500000 }),
    );
    const provider = createDeepLProvider({ apiKey: FREE_KEY, apiUrl: '', fetchImpl });

    const state = await provider.healthCheck();

    expect(calls[0]?.url).toBe('https://api-free.deepl.com/v2/usage');
    expect(state).toEqual({ ok: true, detail: 'characters 1200 / 500000' });
    expect(JSON.stringify(state)).not.toContain(FREE_KEY);
  });

  it('reports a failed health check without throwing', async () => {
    const { fetchImpl } = stubFetch(() => new Response('', { status: 403 }));
    const provider = createDeepLProvider({ apiKey: FREE_KEY, apiUrl: '', fetchImpl });

    expect(await provider.healthCheck()).toEqual({
      ok: false,
      detail: 'usage probe returned HTTP 403',
    });
  });

  it('names a timed-out probe and a network failure apart', async () => {
    const timedOut = createDeepLProvider({
      apiKey: FREE_KEY,
      apiUrl: '',
      fetchImpl: async () => {
        const error = new Error('The operation was aborted due to timeout');
        error.name = 'TimeoutError';
        throw error;
      },
    });
    expect(await timedOut.healthCheck()).toEqual({
      ok: false,
      detail: 'usage probe timed out',
    });

    const offline = createDeepLProvider({
      apiKey: FREE_KEY,
      apiUrl: '',
      fetchImpl: async () => {
        throw new TypeError('fetch failed');
      },
    });
    expect(await offline.healthCheck()).toEqual({
      ok: false,
      detail: 'usage probe failed (network)',
    });
  });
});
