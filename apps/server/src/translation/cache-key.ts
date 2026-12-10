/**
 * Translation cache key (ADR-003, docs/07 §4).
 *
 * Keyed by content, not by message: "ok", "thanks" and greetings dominate chat, so the
 * same sentence from a different person or room costs nothing the second time.
 * The provider is part of the key because quality, codes and billing differ.
 */

import { createHash } from 'node:crypto';

/** Bump when the cached values change shape or the provider's output style changes. */
export const TRANSLATION_CACHE_VERSION = 'v1';
export const TRANSLATION_CACHE_TTL_SECONDS = 30 * 24 * 60 * 60;

/** NFC first: visually identical text must not be cached twice. */
export function hashText(text: string): string {
  return createHash('sha256').update(text.normalize('NFC'), 'utf8').digest('hex');
}

export type CacheKeyInput = {
  readonly provider: string;
  readonly sourceLang: string;
  readonly targetLang: string;
  readonly text: string;
};

export function translationCacheKey(input: CacheKeyInput): string {
  const digest = hashText(input.text);
  return `bb:tr:${TRANSLATION_CACHE_VERSION}:${input.provider}:${input.sourceLang}:${input.targetLang}:${digest}`;
}
