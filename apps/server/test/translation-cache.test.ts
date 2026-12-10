import { describe, expect, it } from 'vitest';
import {
  TRANSLATION_CACHE_TTL_SECONDS,
  hashText,
  translationCacheKey,
} from '../src/translation/cache-key.js';
import {
  createMemoryTranslationCache,
  parseCachedTranslation,
  type CachedTranslation,
} from '../src/translation/cache.js';

const base = { provider: 'fake', sourceLang: 'pt-BR', targetLang: 'ja', text: 'Bom dia' };

describe('translationCacheKey', () => {
  it('is stable for identical input', () => {
    expect(translationCacheKey(base)).toBe(translationCacheKey({ ...base }));
  });

  it('changes with provider, source, target or text', () => {
    const key = translationCacheKey(base);
    expect(translationCacheKey({ ...base, provider: 'deepl' })).not.toBe(key);
    expect(translationCacheKey({ ...base, sourceLang: 'pt-PT' })).not.toBe(key);
    expect(translationCacheKey({ ...base, targetLang: 'de' })).not.toBe(key);
    expect(translationCacheKey({ ...base, text: 'Bom dia!' })).not.toBe(key);
  });

  it('treats visually identical Unicode as one entry', () => {
    // "é" as one code point vs "e" + combining acute.
    expect(hashText('caf\u00e9')).toBe(hashText('cafe\u0301'));
  });

  it('follows the documented key shape and never embeds the text', () => {
    const key = translationCacheKey(base);
    expect(key).toMatch(/^bb:tr:v1:fake:pt-BR:ja:[0-9a-f]{64}$/);
    expect(key).not.toContain('Bom dia');
  });
});

describe('parseCachedTranslation', () => {
  const valid: CachedTranslation = {
    v: 1,
    text: 'おはよう',
    detectedSourceLang: 'PT',
    provider: 'fake',
    billedChars: 7,
  };

  it('accepts a v1 entry', () => {
    expect(parseCachedTranslation(JSON.stringify(valid))).toEqual(valid);
  });

  it('treats a missing, malformed or old entry as a miss', () => {
    expect(parseCachedTranslation(null)).toBeNull();
    expect(parseCachedTranslation('not json')).toBeNull();
    expect(parseCachedTranslation(JSON.stringify({ ...valid, v: 2 }))).toBeNull();
    expect(parseCachedTranslation(JSON.stringify({ text: 'x' }))).toBeNull();
  });
});

describe('createMemoryTranslationCache', () => {
  it('stores and returns an entry', async () => {
    let now = 1_000;
    const cache = createMemoryTranslationCache(() => now);
    const value: CachedTranslation = {
      v: 1,
      text: 'x',
      detectedSourceLang: 'PT',
      provider: 'fake',
      billedChars: 1,
    };

    await cache.set('k', value);
    expect(await cache.get('k')).toEqual(value);

    now += (TRANSLATION_CACHE_TTL_SECONDS - 1) * 1000;
    expect(await cache.get('k')).toEqual(value);

    now += 2_000;
    expect(await cache.get('k')).toBeNull();
  });
});
