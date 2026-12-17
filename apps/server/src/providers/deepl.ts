/**
 * DeepL adapter (docs/03 §5.2, docs/04 §4 task 2.1, FR-23, FR-27).
 *
 * This is the only place that knows DeepL's JSON. Nothing above it sees a vendor error
 * shape (02-RULES §8): every failure maps to one of our codes, and the key never leaves
 * this module — it is not logged, not echoed in an error, and not put in a URL.
 *
 * `fetch` is injected so tests exercise the wire mapping with no network (08-TESTING §3).
 */

import { AppError, DEFAULT_LANGUAGE, LANGUAGES, getLanguage } from '@babelbridge/shared';
import { z } from 'zod';
import type { DependencyState, TranslateInput, TranslateOutput } from './index.js';

/** Same shape as the global fetch; kept explicit so a test stub type-checks. */
export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

/** Provider responses are untrusted (05-SECURITY C-16): cap before parsing. */
const MAX_RESPONSE_BYTES = 1_000_000;

const FREE_HOST = 'https://api-free.deepl.com';
const PAID_HOST = 'https://api.deepl.com';

/**
 * A cold DNS + TLS handshake to DeepL measured 1.7 s on a normal laptop, so a 2 s probe
 * reported a healthy provider as down. Health may be slower than a request, not wrong.
 */
const HEALTH_TIMEOUT_MS = 5_000;

const TranslateResponseSchema = z
  .object({
    translations: z
      .array(
        z
          .object({
            // DeepL answers with its own codes ("PT", "ZH", "EN-US").
            detected_source_language: z.string().min(1),
            text: z.string(),
          })
          .strict(),
      )
      .min(1),
  })
  .strict();

const UsageResponseSchema = z
  .object({
    character_count: z.number().int().nonnegative(),
    character_limit: z.number().int().nonnegative(),
  })
  .strict();

/**
 * Developer (free) keys end in `:fx` and only work on `api-free.deepl.com`; paid keys
 * only work on `api.deepl.com`. Deriving the host from the key means a copied `.env`
 * cannot silently point a paid key at the free host (docs/03 §5.2).
 */
export function resolveDeepLApiUrl(apiKey: string, configuredUrl: string): string {
  const trimmed = configuredUrl.replace(/\/+$/, '');
  const isFreeKey = apiKey.trim().endsWith(':fx');
  if (isFreeKey) return FREE_HOST;
  // A paid key with the example's free default would fail with a confusing 403.
  return trimmed === FREE_HOST ? PAID_HOST : trimmed;
}

/** DeepL code for a canonical language, or undefined when the table has no code for it. */
function deepLCode(canonical: string): string | undefined {
  return getLanguage(canonical)?.deepl ?? undefined;
}

const CANONICAL_BY_DEEPL = new Map<string, string>();
const CANONICAL_BY_DEEPL_BASE = new Map<string, string>();
for (const language of LANGUAGES) {
  const code = language.deepl;
  if (code === null) continue;
  const key = code.toUpperCase();
  // First entry wins for a shared base code: DeepL reports `ZH`, which maps to zh-CN.
  if (!CANONICAL_BY_DEEPL.has(key)) CANONICAL_BY_DEEPL.set(key, language.code);
  const base = key.split('-')[0];
  if (base !== undefined && !CANONICAL_BY_DEEPL_BASE.has(base)) {
    CANONICAL_BY_DEEPL_BASE.set(base, language.code);
  }
}

/** DeepL's detected code back to our canonical form; never trust it as ours. */
export function canonicalFromDeepL(code: string): string | undefined {
  const upper = code.trim().toUpperCase();
  const direct = CANONICAL_BY_DEEPL.get(upper);
  if (direct !== undefined) return direct;
  // DeepL answers with region-stripped codes for some languages ("PT" for pt-BR, "EN-US"
  // for en), so an exact miss falls back to the base language.
  const base = upper.split('-')[0];
  return base === undefined ? undefined : CANONICAL_BY_DEEPL_BASE.get(base);
}

/** One place that maps HTTP status to our vocabulary (docs/06 §1.3). */
function errorForStatus(status: number): AppError {
  if (status === 429) return new AppError('PROVIDER_RATE_LIMITED', undefined, { provider: 'deepl' });
  // DeepL's documented "quota exceeded" status.
  if (status === 456) return new AppError('PROVIDER_QUOTA_EXCEEDED', undefined, { provider: 'deepl' });
  if (status === 401 || status === 403) {
    return new AppError('PROVIDER_UNAVAILABLE', undefined, { provider: 'deepl', reason: 'auth' });
  }
  if (status >= 500) return new AppError('PROVIDER_UNAVAILABLE', undefined, { provider: 'deepl' });
  return new AppError('TRANSLATION_FAILED', undefined, { provider: 'deepl', status });
}

async function readCapped(response: Response): Promise<string> {
  const raw = await response.text();
  if (Buffer.byteLength(raw, 'utf8') > MAX_RESPONSE_BYTES) {
    throw new AppError('PROVIDER_UNAVAILABLE', undefined, {
      provider: 'deepl',
      reason: 'response too large',
    });
  }
  return raw;
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new AppError('PROVIDER_UNAVAILABLE', undefined, {
      provider: 'deepl',
      reason: 'malformed response',
    });
  }
}

export type DeepLProviderOptions = {
  readonly apiKey: string;
  /** Config default; the key suffix has the final say on which host is used. */
  readonly apiUrl: string;
  readonly fetchImpl?: FetchLike;
};

export function createDeepLProvider(options: DeepLProviderOptions) {
  const apiKey = options.apiKey.trim();
  const baseUrl = resolveDeepLApiUrl(apiKey, options.apiUrl);
  const fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));

  const authHeaders = {
    Authorization: `DeepL-Auth-Key ${apiKey}`,
    'Content-Type': 'application/json',
  } as const;

  return {
    name: 'deepl' as const,

    supports(languageCode: string): boolean {
      return deepLCode(languageCode) !== undefined;
    },

    async translate(input: TranslateInput, signal: AbortSignal): Promise<TranslateOutput> {
      const targetLang = deepLCode(input.targetLang);
      if (targetLang === undefined) {
        // Unsupported before any I/O; `translateOne` usually gates this already.
        throw new AppError('TRANSLATION_FAILED', undefined, { targetLang: 'unsupported' });
      }
      // Omitting source_lang auto-detects for an unknown author language or a future
      // language with no DeepL code.
      // DeepL accepts a region only on target_lang: source_lang must be the base code
      // (`PT`, not `PT-BR`; a region there is HTTP 400 "source_lang not supported").
      const sourceCode = input.sourceLang === null ? undefined : deepLCode(input.sourceLang);
      const sourceLang = sourceCode?.split('-')[0];
      const body = {
        text: [input.text],
        target_lang: targetLang,
        preserve_formatting: true,
        ...(sourceLang === undefined ? {} : { source_lang: sourceLang }),
      };

      let response: Response;
      try {
        response = await fetchImpl(`${baseUrl}/v2/translate`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify(body),
          signal,
        });
      } catch (error) {
        // The transport layer maps timeouts; anything else is an outage, never a crash.
        if (error instanceof AppError) throw error;
        if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
          throw new AppError('PROVIDER_TIMEOUT', undefined, { provider: 'deepl' });
        }
        throw new AppError('PROVIDER_UNAVAILABLE', undefined, { provider: 'deepl' });
      }

      if (!response.ok) throw errorForStatus(response.status);

      const parsed = TranslateResponseSchema.safeParse(parseJson(await readCapped(response)));
      if (!parsed.success) {
        throw new AppError('PROVIDER_UNAVAILABLE', undefined, {
          provider: 'deepl',
          reason: 'unexpected response shape',
        });
      }

      const first = parsed.data.translations[0];
      if (first === undefined) {
        throw new AppError('PROVIDER_UNAVAILABLE', undefined, { provider: 'deepl' });
      }

      return {
        text: first.text,
        // Never pass a vendor code upward; fall back to what we asked about.
        detectedSourceLang:
          canonicalFromDeepL(first.detected_source_language) ??
          input.sourceLang ??
          DEFAULT_LANGUAGE,
        provider: 'deepl',
        // DeepL bills per character of the submitted text.
        billedChars: input.text.length,
      };
    },

    async healthCheck(): Promise<DependencyState> {
      try {
        const response = await fetchImpl(`${baseUrl}/v2/usage`, {
          method: 'GET',
          headers: { Authorization: `DeepL-Auth-Key ${apiKey}` },
          signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
        });
        if (!response.ok) {
          return { ok: false, detail: `usage probe returned HTTP ${response.status}` };
        }
        const parsed = UsageResponseSchema.safeParse(parseJson(await readCapped(response)));
        if (!parsed.success) return { ok: false, detail: 'usage probe returned an unknown shape' };
        return {
          ok: true,
          detail: `characters ${parsed.data.character_count} / ${parsed.data.character_limit}`,
        };
      } catch (error) {
        // A probe failure is a state, not an exception (health.ts expects a value).
        const timedOut =
          error instanceof Error &&
          (error.name === 'AbortError' || error.name === 'TimeoutError');
        return {
          ok: false,
          detail: timedOut ? 'usage probe timed out' : 'usage probe failed (network)',
        };
      }
    },
  };
}
