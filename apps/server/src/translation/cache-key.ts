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
  /** The room's glossary: the same text under a different list is a different result. */
  readonly glossary?: readonly string[];
};

/**
 * The digest covers the text and, when the room has one, its glossary. A room without
 * terms hashes exactly as before, so existing entries stay valid (docs/07 §4.1).
 */
function digestOf(input: CacheKeyInput): string {
  const terms = input.glossary ?? [];
  if (terms.length === 0) return hashText(input.text);
  // Sorted: the owner's list order must not create a second key for the same meaning.
  return hashText(`${input.text}\u0000${[...terms].sort().join('\u0000')}`);
}

export function translationCacheKey(input: CacheKeyInput): string {
  const digest = digestOf(input);
  return `bb:tr:${TRANSLATION_CACHE_VERSION}:${input.provider}:${input.sourceLang}:${input.targetLang}:${digest}`;
}
