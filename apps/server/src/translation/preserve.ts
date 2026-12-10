/**
 * FR-29 — code, URLs, @mentions and numbers are preserved, not translated.
 *
 * A machine translator rewrites whatever text it is given, including things that must stay
 * byte-identical: `npm run dev` inside backticks, a link people need to click, an @mention
 * that would stop resolving, a number whose digits are the message. So the service masks
 * those spans with opaque tokens before the provider call and restores them afterwards.
 *
 * Restoration is checked, not assumed: a provider that drops, duplicates or renumbers a
 * token would corrupt the message, so a lost token is a translation failure (the caller
 * then delivers the original) rather than silently mangled text (02-RULES §8).
 *
 * Nothing here is provider-specific — the tokens are plain text, so the fake provider and
 * any real adapter behave the same way.
 */

/** A span that must survive untouched, in priority order (code before its contents). */
const PRESERVED_SEGMENT_SOURCE = [
  // Fenced code block, across lines.
  '```[\\s\\S]*?```',
  // Inline code, never spanning a line.
  '`[^`\\n]+`',
  // URLs: a translated link is a broken link.
  'https?:\\/\\/[^\\s<>"\'`]+',
  'www\\.[^\\s<>"\'`]+',
  // @mentions, so a handle still resolves after translation.
  '@[\\p{L}\\p{N}_]{1,64}',
  // Numbers, including times, versions and ranges, but never a digit glued to a letter
  // ("10h" stays as one word and is left to the provider) and never the sentence's own
  // punctuation, so "10:30," keeps its comma outside the span.
  '(?<![\\p{L}\\p{N}])\\d(?:[\\d.,:/+-]*\\d)?(?![\\p{L}\\p{N}])',
].join('|');

/** Delimiters in preference order; the first one absent from the text is used. */
const OPENERS: readonly { readonly open: string; readonly close: string }[] = [
  { open: '{{', close: '}}' },
  { open: '[[', close: ']]' },
  { open: '<<', close: '>>' },
  { open: '(%', close: '%)' },
];

/** Thrown when the provider did not return a preserved span exactly once. */
export class PreservedSegmentLostError extends Error {
  constructor() {
    super('a preserved segment is missing from the provider output');
    this.name = 'PreservedSegmentLostError';
  }
}

export type MaskedText = {
  /** The text to send to the provider. */
  readonly masked: string;
  /** The original spans, in token order. Empty when there was nothing to preserve. */
  readonly tokens: readonly string[];
  /** Puts the spans back. Throws `PreservedSegmentLostError` if any token is damaged. */
  restore(translated: string): string;
};

/**
 * The literal text itself when it already contains every delimiter we would use — masking
 * with a token the author typed would make restoration ambiguous.
 */
function chooseDelimiters(
  text: string,
): { readonly open: string; readonly close: string } | null {
  for (const candidate of OPENERS) {
    if (!text.includes(candidate.open)) return candidate;
  }
  return null;
}

export function maskPreserved(text: string): MaskedText {
  const delimiters = chooseDelimiters(text);
  if (delimiters === null) {
    return { masked: text, tokens: [], restore: (translated) => translated };
  }

  const { open, close } = delimiters;
  const tokens: string[] = [];
  const masked = text.replace(new RegExp(PRESERVED_SEGMENT_SOURCE, 'gu'), (segment) => {
    const token = `${open}${tokens.length}${close}`;
    tokens.push(segment);
    return token;
  });

  return {
    masked,
    tokens,
    restore(translated) {
      let output = translated;
      for (const [index, segment] of tokens.entries()) {
        const token = `${open}${index}${close}`;
        // `split` counts occurrences without regex, so a `$` in a code span is just text.
        if (output.split(token).length !== 2) throw new PreservedSegmentLostError();
        output = output.split(token).join(segment);
      }
      return output;
    },
  };
}
