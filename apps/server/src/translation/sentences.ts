/**
 * Sentence split for partial translation (FR-48, Phase 6.1).
 *
 * A long message translated in one call shows nothing until the provider answers. Split
 * into sentences, the first sentence can reach the reader while the rest is still in
 * flight — the same provider work, a much shorter wait for something to read.
 *
 * Two rules make this safe:
 *   - the chunks join back into exactly the original text, so nothing is dropped or reordered;
 *   - short text is one chunk, so the common case costs the same call count as before.
 */

/** Below this length one call is faster than the bookkeeping of several. */
export const STREAM_MIN_CHARS = 240;

/** Hard cap: a 4-part message costs 4 calls, and the win is the first part, not the tenth. */
export const STREAM_MAX_PARTS = 4;

/** A fragment this short is glued to its neighbour, so a stray "e.g." cannot make a 1-word part. */
const MIN_PART_CHARS = 24;

/** Sentence end in the scripts we serve. Latin, Japanese and Chinese punctuation. */
const SENTENCE_END = /[.!?。！？]+[\s"'”’)\]]*|[\n]+/gu;

/**
 * The text in order-preserving chunks that concatenate to the input.
 *
 * One sentence bigger than the cap stays whole: cutting mid-sentence would translate half
 * a clause, which reads worse than waiting.
 */
export function splitForTranslation(
  text: string,
  options: { readonly minChars?: number; readonly maxParts?: number } = {},
): string[] {
  const minChars = options.minChars ?? STREAM_MIN_CHARS;
  const maxParts = options.maxParts ?? STREAM_MAX_PARTS;
  if (text.length < minChars || maxParts < 2) return [text];

  const pieces: string[] = [];
  let cursor = 0;
  for (const match of text.matchAll(SENTENCE_END)) {
    const end = match.index + match[0].length;
    pieces.push(text.slice(cursor, end));
    cursor = end;
  }
  if (cursor < text.length) pieces.push(text.slice(cursor));

  if (pieces.length < 2) return [text];

  // Glue tiny fragments forward so every chunk carries a visible piece of the message.
  const merged: string[] = [];
  for (const piece of pieces) {
    const last = merged.at(-1);
    if (last !== undefined && last.length < MIN_PART_CHARS) merged[merged.length - 1] = last + piece;
    else merged.push(piece);
  }
  if ((merged.at(-1)?.length ?? 0) < MIN_PART_CHARS && merged.length > 1) {
    const tail = merged.pop() ?? '';
    merged[merged.length - 1] = (merged.at(-1) ?? '') + tail;
  }

  // Balance the load: never send more than `maxParts` calls for one message.
  const perPart = Math.ceil(merged.length / Math.max(1, maxParts));
  const chunks: string[] = [];
  for (let index = 0; index < merged.length; index += perPart) {
    chunks.push(merged.slice(index, index + perPart).join(''));
  }
  return chunks.length > 1 ? chunks : [text];
}
