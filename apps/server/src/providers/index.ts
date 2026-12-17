/**
 * Translation provider seam (03-ARCHITECTURE §5.1, ADR-010).
 *
 * DeepL is the only real translator (providers/deepl.ts); `fake` stays the default for
 * tests and offline work. This file owns that routing, so nothing above it knows which
 * vendor answered.
 */

import { AppError, getLanguage, type ProviderPreference } from '@babelbridge/shared';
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

/** Wrapped so the service and everything above it never learn about breaking (docs/03 §5.3):
 * a dead provider must fail fast, not cost 2.5 s per message. */
function withBreaker(
  provider: TranslationProvider,
  config: AppConfig,
  logger: Logger,
): TranslationProvider {
  logger.debug('provider.selected', { provider: provider.name });
  return createBreakerProvider(provider, {
    failureThreshold: config.breaker.failureThreshold,
    openMs: config.breaker.openMs,
    logger,
  });
}

/** A DeepL adapter wrapped in the breaker, or undefined when no key is configured. */
function createDeepLFromConfig(
  config: AppConfig,
  logger: Logger,
): TranslationProvider | undefined {
  if (config.deeplApiKey === undefined || config.deeplApiKey.trim() === '') return undefined;
  return withBreaker(
    createDeepLProvider({ apiKey: config.deeplApiKey, apiUrl: config.deeplApiUrl }),
    config,
    logger,
  );
}

export function createProvider(config: AppConfig, logger: Logger): TranslationProvider {
  switch (config.provider) {
    case 'fake':
      return createFakeProvider();
    case 'deepl':
      return (
        createDeepLFromConfig(config, logger) ??
        createPendingProvider('deepl', 'DEEPL_API_KEY is empty')
      );
  }
}

/**
 * Every translator this server can actually reach, for the per-room choice (Phase 6.6).
 * `default` is the configured PROVIDER; the others are named vendors with a real adapter.
 * A vendor with no credentials is absent from `available`, so the owner is never offered
 * a choice that would fail every message.
 */
export type ProviderRegistry = {
  readonly defaultProvider: TranslationProvider;
  readonly byPreference: Partial<
    Record<Exclude<ProviderPreference, 'default'>, TranslationProvider>
  >;
  readonly available: ProviderPreference[];
};

export function createProviderRegistry(config: AppConfig, logger: Logger): ProviderRegistry {
  const deepl = createDeepLFromConfig(config, logger);
  const byPreference: ProviderRegistry['byPreference'] = {
    ...(deepl === undefined ? {} : { deepl }),
  };
  return {
    defaultProvider: createProvider(config, logger),
    byPreference,
    available: ['default', ...(Object.keys(byPreference) as ProviderPreference[])],
  };
}
