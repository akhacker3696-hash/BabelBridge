import { describe, expect, it } from 'vitest';
import {
  MAX_MESSAGE_LENGTH,
  MAX_COMBINING_RATIO,
  MessageTextSchema,
  SendMessageSchema,
  combiningMarkRatio,
  normalizeText,
  isSupportedLanguage,
  getLanguage,
  LANGUAGES,
  AppError,
} from '@babelbridge/shared';

const ids = {
  clientId: '6f1c2a10-8f5e-4b8e-9c1a-1f2b3c4d5e6f',
  roomId: '2a7d4b31-0c9e-4f2a-8b6d-3c5e7a9b1d2f',
} as const;

describe('normalizeText', () => {
  it('strips bidi overrides that could spoof the UI (C-12)', () => {
    expect(normalizeText('hello\u202Eworld')).toBe('helloworld');
  });

  it('strips zero-width characters', () => {
    expect(normalizeText('he\u200Bllo\u200D')).toBe('hello');
  });

  it('normalises newlines and trims', () => {
    expect(normalizeText('  a\r\nb  ')).toBe('a\nb');
  });

  it('preserves case, because it carries meaning', () => {
    expect(normalizeText('Straße')).toBe('Straße');
  });
});

describe('combining-mark cap (C-12)', () => {
  const stack = (base: string, marks: number): string => base + '\u0301'.repeat(marks);

  it('leaves accented and non-Latin text untouched', () => {
    expect(normalizeText('Café façade')).toBe('Café façade');
    expect(normalizeText('مَرْحَبًا')).toBe('مَرْحَبًا');
    // Keycap emoji are one base plus two combining code points (ratio 0.67).
    expect(normalizeText('1\uFE0F\u20E3')).toBe('1\uFE0F\u20E3');
  });

  it('reports the share of combining marks', () => {
    expect(combiningMarkRatio('abc')).toBe(0);
    expect(combiningMarkRatio('')).toBe(0);
    expect(combiningMarkRatio(stack('a', 3))).toBeCloseTo(0.75);
  });

  it('drops the excess marks of a zalgo flood and keeps the base character', () => {
    const flood = stack('a', 60);
    const capped = normalizeText(flood);

    expect(capped.length).toBeLessThan(flood.length);
    // NFC composes the first mark into the base letter: 'a' + U+0301 is 'á'.
    expect(capped.startsWith('á')).toBe(true);
    expect(combiningMarkRatio(capped)).toBeLessThanOrEqual(MAX_COMBINING_RATIO);
  });

  it('caps a flood spread over many base characters without losing any of them', () => {
    const flooded = 'hello'
      .split('')
      .map((letter) => stack(letter, 20))
      .join('');
    const capped = normalizeText(flooded);
    // Strip marks again (NFD) to check the letters themselves survived.
    const bases = Array.from(capped.normalize('NFD'))
      .filter((point) => !/^\p{M}$/u.test(point))
      .join('');

    expect(bases).toBe('hello');
    expect(combiningMarkRatio(capped)).toBeLessThanOrEqual(MAX_COMBINING_RATIO);
  });

  it('still accepts the capped text as a message', () => {
    const parsed = MessageTextSchema.parse(stack('a', 60));

    expect(parsed.startsWith('á')).toBe(true);
    expect(combiningMarkRatio(parsed)).toBeLessThanOrEqual(MAX_COMBINING_RATIO);
  });
});

describe('MessageTextSchema', () => {
  it('accepts a normal message', () => {
    expect(MessageTextSchema.safeParse('Bom dia!').success).toBe(true);
  });

  it('accepts exactly the maximum length', () => {
    expect(MessageTextSchema.safeParse('a'.repeat(MAX_MESSAGE_LENGTH)).success).toBe(true);
  });

  it('rejects one character over the maximum', () => {
    expect(MessageTextSchema.safeParse('a'.repeat(MAX_MESSAGE_LENGTH + 1)).success).toBe(false);
  });

  it('rejects an empty message', () => {
    expect(MessageTextSchema.safeParse('   ').success).toBe(false);
  });

  it('rejects a message made only of invisible characters', () => {
    expect(MessageTextSchema.safeParse('\u202E\u200B\uFEFF').success).toBe(false);
  });

  it('rejects control characters', () => {
    expect(MessageTextSchema.safeParse('a\u0000b').success).toBe(false);
  });

  it('allows newlines and tabs', () => {
    expect(MessageTextSchema.safeParse('line one\nline two\tend').success).toBe(true);
  });

  it('returns the normalized text', () => {
    const parsed = MessageTextSchema.parse('  h\u200Bello  ');
    expect(parsed).toBe('hello');
  });
});

describe('SendMessageSchema', () => {
  it('accepts a valid payload', () => {
    expect(SendMessageSchema.safeParse({ ...ids, text: 'hi' }).success).toBe(true);
  });

  it('rejects a smuggled userId (C-06)', () => {
    const result = SendMessageSchema.safeParse({
      ...ids,
      text: 'hi',
      userId: 'aaaaaaaa-0000-4000-8000-000000000000',
    });
    expect(result.success).toBe(false);
  });

  it('rejects a client-supplied translatedText', () => {
    const result = SendMessageSchema.safeParse({ ...ids, text: 'hi', translatedText: 'injected' });
    expect(result.success).toBe(false);
  });

  it('rejects a non-uuid clientId', () => {
    expect(SendMessageSchema.safeParse({ ...ids, clientId: 'nope', text: 'hi' }).success).toBe(false);
  });

  it('rejects an unsupported language hint', () => {
    expect(SendMessageSchema.safeParse({ ...ids, text: 'hi', lang: 'xx' }).success).toBe(false);
  });
});

describe('language table', () => {
  it('knows the languages the product promises', () => {
    for (const code of ['en', 'pt-BR', 'ja', 'de', 'ar']) {
      expect(isSupportedLanguage(code)).toBe(true);
    }
  });

  it('marks RTL languages', () => {
    expect(getLanguage('ar')?.dir).toBe('rtl');
    expect(getLanguage('he')?.dir).toBe('rtl');
    expect(getLanguage('en')?.dir).toBe('ltr');
  });

  it('maps every supported language to a DeepL target code', () => {
    for (const [code, deepl] of [
      ['ar', 'AR'],
      ['he', 'HE'],
      ['hi', 'HI'],
      ['th', 'TH'],
      ['vi', 'VI'],
      ['ja', 'JA'],
    ] as const) {
      expect(getLanguage(code)?.deepl).toBe(deepl);
    }
    for (const language of LANGUAGES) {
      expect(language.deepl).not.toBeNull();
    }
  });

  it('rejects unknown codes', () => {
    expect(isSupportedLanguage('klingon')).toBe(false);
  });
});

describe('AppError', () => {
  it('maps a code to its HTTP status and user copy', () => {
    const error = new AppError('MESSAGE_TOO_LONG');
    expect(error.httpStatus).toBe(400);
    expect(error.message.length).toBeGreaterThan(0);
    expect(error.toBody('req-1').error.code).toBe('MESSAGE_TOO_LONG');
  });

  it('keeps details when provided and omits them otherwise', () => {
    expect(new AppError('RATE_LIMITED').toBody().error.details).toBeUndefined();
    expect(new AppError('RATE_LIMITED', undefined, { retryAfterMs: 4200 }).toBody().error.details).toEqual({
      retryAfterMs: 4200,
    });
  });
});
