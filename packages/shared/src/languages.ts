/**
 * The single source of truth for supported languages (G1, FR-30).
 *
 * `code`   — canonical form used by the app and the wire (`pt-BR`, `ja`).
 * `deepl`  — DeepL's code, or null when DeepL cannot serve that language.
 * `google` — Google v3's lowercase code; only used when the fallback is enabled.
 * `dir`    — text direction, for `dir="auto"` fallbacks and layout checks.
 *
 * Phase-0 seed. At P2 this table must be reconciled against the vendors' published
 * language lists; `TranslationProvider.supports()` is the runtime gate, so an
 * optimistic entry here can only cost a failed translation, never a wrong one.
 */

export type TextDirection = 'ltr' | 'rtl';

export type Language = {
  readonly code: string;
  readonly name: string;
  readonly nativeName: string;
  readonly dir: TextDirection;
  readonly deepl: string | null;
  readonly google: string;
};

export const LANGUAGES: readonly Language[] = [
  { code: 'ar', name: 'Arabic', nativeName: 'العربية', dir: 'rtl', deepl: null, google: 'ar' },
  { code: 'cs', name: 'Czech', nativeName: 'Čeština', dir: 'ltr', deepl: 'CS', google: 'cs' },
  { code: 'da', name: 'Danish', nativeName: 'Dansk', dir: 'ltr', deepl: 'DA', google: 'da' },
  { code: 'de', name: 'German', nativeName: 'Deutsch', dir: 'ltr', deepl: 'DE', google: 'de' },
  { code: 'el', name: 'Greek', nativeName: 'Ελληνικά', dir: 'ltr', deepl: 'EL', google: 'el' },
  { code: 'en', name: 'English', nativeName: 'English', dir: 'ltr', deepl: 'EN', google: 'en' },
  { code: 'es', name: 'Spanish', nativeName: 'Español', dir: 'ltr', deepl: 'ES', google: 'es' },
  { code: 'fi', name: 'Finnish', nativeName: 'Suomi', dir: 'ltr', deepl: 'FI', google: 'fi' },
  { code: 'fr', name: 'French', nativeName: 'Français', dir: 'ltr', deepl: 'FR', google: 'fr' },
  { code: 'he', name: 'Hebrew', nativeName: 'עברית', dir: 'rtl', deepl: null, google: 'he' },
  { code: 'hi', name: 'Hindi', nativeName: 'हिन्दी', dir: 'ltr', deepl: null, google: 'hi' },
  { code: 'hu', name: 'Hungarian', nativeName: 'Magyar', dir: 'ltr', deepl: 'HU', google: 'hu' },
  { code: 'id', name: 'Indonesian', nativeName: 'Bahasa Indonesia', dir: 'ltr', deepl: 'ID', google: 'id' },
  { code: 'it', name: 'Italian', nativeName: 'Italiano', dir: 'ltr', deepl: 'IT', google: 'it' },
  { code: 'ja', name: 'Japanese', nativeName: '日本語', dir: 'ltr', deepl: 'JA', google: 'ja' },
  { code: 'ko', name: 'Korean', nativeName: '한국어', dir: 'ltr', deepl: 'KO', google: 'ko' },
  { code: 'nb', name: 'Norwegian Bokmål', nativeName: 'Norsk bokmål', dir: 'ltr', deepl: 'NB', google: 'no' },
  { code: 'nl', name: 'Dutch', nativeName: 'Nederlands', dir: 'ltr', deepl: 'NL', google: 'nl' },
  { code: 'pl', name: 'Polish', nativeName: 'Polski', dir: 'ltr', deepl: 'PL', google: 'pl' },
  { code: 'pt-BR', name: 'Portuguese (Brazil)', nativeName: 'Português (Brasil)', dir: 'ltr', deepl: 'PT-BR', google: 'pt' },
  { code: 'pt-PT', name: 'Portuguese (Portugal)', nativeName: 'Português (Portugal)', dir: 'ltr', deepl: 'PT-PT', google: 'pt' },
  { code: 'ro', name: 'Romanian', nativeName: 'Română', dir: 'ltr', deepl: 'RO', google: 'ro' },
  { code: 'ru', name: 'Russian', nativeName: 'Русский', dir: 'ltr', deepl: 'RU', google: 'ru' },
  { code: 'sv', name: 'Swedish', nativeName: 'Svenska', dir: 'ltr', deepl: 'SV', google: 'sv' },
  { code: 'th', name: 'Thai', nativeName: 'ไทย', dir: 'ltr', deepl: null, google: 'th' },
  { code: 'tr', name: 'Turkish', nativeName: 'Türkçe', dir: 'ltr', deepl: 'TR', google: 'tr' },
  { code: 'uk', name: 'Ukrainian', nativeName: 'Українська', dir: 'ltr', deepl: 'UK', google: 'uk' },
  { code: 'vi', name: 'Vietnamese', nativeName: 'Tiếng Việt', dir: 'ltr', deepl: null, google: 'vi' },
  { code: 'zh-CN', name: 'Chinese (Simplified)', nativeName: '简体中文', dir: 'ltr', deepl: 'ZH', google: 'zh-CN' },
  { code: 'zh-TW', name: 'Chinese (Traditional)', nativeName: '繁體中文', dir: 'ltr', deepl: 'ZH', google: 'zh-TW' },
];

const BY_CODE = new Map<string, Language>(LANGUAGES.map((language) => [language.code, language]));

export const DEFAULT_LANGUAGE = 'en';

export function getLanguage(code: string): Language | undefined {
  return BY_CODE.get(code);
}

export function isSupportedLanguage(code: string): boolean {
  return BY_CODE.has(code);
}

/** True when the two codes would produce no translation work (FR-26). */
export function isSameLanguage(a: string, b: string): boolean {
  if (a === b) return true;
  const left = getLanguage(a);
  const right = getLanguage(b);
  if (left === undefined || right === undefined) return false;
  // pt-BR and pt-PT are distinct targets even though both map to Google's `pt`.
  return left.code === right.code;
}
