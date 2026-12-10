/**
 * Translation provider seam (03-ARCHITECTURE §5.1, ADR-010).
 *
 * `fake` stays the default for tests and offline work. `deepl` is the primary real
 * adapter (providers/deepl.ts); `google` remains an unimplemented fallback for the
 * languages DeepL cannot serve (docs/04 task 2.2, FR-27). This file owns that routing,
 * so nothing above it knows which vendor answered.
 */

import { AppError, getLanguage } from '@babelbridge/shared';
import type { AppConfig, ProviderName } from '../config.js';
import type { Logger } from '../logger.js';
import { createBreakerProvider } from './breaker.js';
import { createDeepLProvider } from './deepl.js';

export type DependencyState = {
  readonly ok: boolean;
  readonly detail?: string;
};

export type TranslateInput = {
  readonly text: string;
  readonly sourceLang: string | null;
  readonly targetLang: string;
};

export type TranslateOutput = {
  readonly text: string;
  readonly detectedSourceLang: string;
  readonly provider: ProviderName;
  readonly billedChars: number;
};

export type TranslationProvider = {
  readonly name: ProviderName;
  supports(languageCode: string): boolean;
  translate(input: TranslateInput, signal: AbortSignal): Promise<TranslateOutput>;
  healthCheck(): Promise<DependencyState>;
};

/**
 * Deterministic, offline, free. Output is `[target] original`, which makes call
 * counts and fan-out assertions obvious in tests (08-TESTING §3.1).
 */
export function createFakeProvider(): TranslationProvider {
  return {
    name: 'fake',
    supports: (languageCode) => getLanguage(languageCode) !== undefined,
    translate: async (input) => {
      if (getLanguage(input.targetLang) === undefined) {
        throw new AppError('TRANSLATION_FAILED', undefined, { targetLang: 'unsupported' });
      }
      return {
        text: `[${input.targetLang}] ${input.text}`,
        detectedSourceLang: input.sourceLang ?? 'und',
        provider: 'fake',
        billedChars: input.text.length,
      };
    },
    healthCheck: async () => ({ ok: true, detail: 'deterministic fake, no network' }),
  };
}

/** Selected but not configured: refuse work, report the truth on /healthz. */
function createPendingProvider(name: ProviderName, detail: string): TranslationProvider {
  return {
    name,
    supports: () => false,
    translate: async () => {
      throw new AppError('PROVIDER_UNAVAILABLE', undefined, { provider: name, reason: detail });
    },
    healthCheck: async () => ({ ok: false, detail }),
  };
}

export function createProvider(config: AppConfig, logger: Logger): TranslationProvider {
  switch (config.provider) {
    case 'fake':
      return createFakeProvider();
    case 'deepl': {
      // Config guarantees the key when PROVIDER=deepl, so this is a shape check only.
      if (config.deeplApiKey === undefined || config.deeplApiKey.trim() === '') {
        return createPendingProvider('deepl', 'DEEPL_API_KEY is empty');
      }
      logger.debug('provider.selected', { provider: 'deepl' });
      // Wrapped here so the service and everything above it never learn about breaking
      // (docs/03 §5.3): a dead provider must fail fast, not cost 2.5 s per message.
      return createBreakerProvider(
        createDeepLProvider({
          apiKey: config.deeplApiKey,
          apiUrl: config.deeplApiUrl,
        }),
        {
          failureThreshold: config.breaker.failureThreshold,
          openMs: config.breaker.openMs,
          logger,
        },
      );
    }
    case 'google':
      return createPendingProvider(
        'google',
        'Google fallback is not implemented (docs/04 task 2.2); use PROVIDER=deepl or fake',
      );
  }
}
