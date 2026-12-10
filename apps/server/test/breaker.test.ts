/**
 * Circuit breaker (docs/03 §5.3, C-16, task 4.7).
 *
 * The assertion that matters is call count: an open breaker must stop paying the
 * provider, and a half-open probe must cost exactly one call.
 */

import { describe, expect, it } from 'vitest';
import { AppError } from '@babelbridge/shared';
import { createLogger } from '../src/logger.js';
import { createBreakerProvider } from '../src/providers/breaker.js';
import { createFakeProvider, type TranslationProvider } from '../src/providers/index.js';

const logger = createLogger({ level: 'error', sink: () => undefined });

type Fixture = {
  provider: TranslationProvider;
  calls: () => number;
  setBroken: (broken: boolean) => void;
  advance: (ms: number) => void;
};

function setup(overrides: { failureThreshold?: number; openMs?: number } = {}): Fixture {
  const base = createFakeProvider();
  let broken = true;
  let calls = 0;
  let clock = 1_000;

  const inner: TranslationProvider = {
    name: 'deepl',
    supports: base.supports,
    translate: async (input) => {
      calls += 1;
      if (broken) throw new AppError('PROVIDER_UNAVAILABLE');
      return {
        text: `[${input.targetLang}] ${input.text}`,
        detectedSourceLang: 'pt',
        provider: 'deepl',
        billedChars: input.text.length,
      };
    },
    healthCheck: async () => ({ ok: !broken }),
  };

  return {
    provider: createBreakerProvider(inner, {
      failureThreshold: overrides.failureThreshold ?? 5,
      openMs: overrides.openMs ?? 30_000,
      logger,
      now: () => clock,
    }),
    calls: () => calls,
    setBroken: (value) => {
      broken = value;
    },
    advance: (ms) => {
      clock += ms;
    },
  };
}

const request = { text: 'Bom dia', sourceLang: 'pt-BR', targetLang: 'ja' } as const;

async function attempt(provider: TranslationProvider): Promise<unknown> {
  try {
    return await provider.translate(request, AbortSignal.timeout(1_000));
  } catch (error) {
    return error;
  }
}

describe('circuit breaker', () => {
  it('opens after the configured consecutive failures and then stops calling', async () => {
    const fixture = setup();

    for (let index = 0; index < 5; index += 1) {
      await attempt(fixture.provider);
    }
    expect(fixture.calls()).toBe(5);

    const error = await attempt(fixture.provider);
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).code).toBe('PROVIDER_UNAVAILABLE');
    expect(fixture.calls()).toBe(5);
  });

  it('lets exactly one probe through after the open window and closes on success', async () => {
    const fixture = setup();
    for (let index = 0; index < 5; index += 1) await attempt(fixture.provider);

    // Still inside the window: no probe.
    fixture.advance(29_999);
    await attempt(fixture.provider);
    expect(fixture.calls()).toBe(5);

    fixture.advance(1);
    fixture.setBroken(false);

    const result = await fixture.provider.translate(request, AbortSignal.timeout(1_000));
    expect(result.text).toBe('[ja] Bom dia');
    expect(fixture.calls()).toBe(6);

    // Closed again: normal traffic flows and needs no further probe gating.
    fixture.setBroken(true);
    fixture.setBroken(false);
    await fixture.provider.translate(request, AbortSignal.timeout(1_000));
    expect(fixture.calls()).toBe(7);
  });

  it('reopens when the half-open probe fails', async () => {
    const fixture = setup();
    for (let index = 0; index < 5; index += 1) await attempt(fixture.provider);

    fixture.advance(30_000);
    await attempt(fixture.provider);
    expect(fixture.calls()).toBe(6);

    // Reopened for a fresh window: the next call is rejected without touching the provider.
    await attempt(fixture.provider);
    expect(fixture.calls()).toBe(6);
  });

  it('only counts consecutive failures, so one success resets the count', async () => {
    const fixture = setup();

    for (let index = 0; index < 4; index += 1) await attempt(fixture.provider);
    fixture.setBroken(false);
    await fixture.provider.translate(request, AbortSignal.timeout(1_000));
    fixture.setBroken(true);
    for (let index = 0; index < 4; index += 1) await attempt(fixture.provider);

    // Nine calls, none rejected: four failures never reached the threshold.
    expect(fixture.calls()).toBe(9);
  });

  it('does not count an unsupported-language failure as a provider outage', async () => {
    let calls = 0;
    // TRANSLATION_FAILED is our own refusal, not evidence the provider is down.
    const provider = createBreakerProvider(
      {
        name: 'deepl',
        supports: () => true,
        translate: async () => {
          calls += 1;
          throw new AppError('TRANSLATION_FAILED');
        },
        healthCheck: async () => ({ ok: true }),
      },
      { failureThreshold: 2, openMs: 60_000, logger },
    );

    for (let index = 0; index < 4; index += 1) await attempt(provider);
    expect(calls).toBe(4);
  });

  it('reports down while a half-open probe runs instead of paying for a health call', async () => {
    let clock = 1_000;
    let calls = 0;
    let healthCalls = 0;
    let releaseProbe: (() => void) | undefined;

    const provider = createBreakerProvider(
      {
        name: 'deepl',
        supports: () => true,
        translate: async () => {
          calls += 1;
          // The first two calls open the breaker; the third is the probe and hangs.
          if (calls <= 2) throw new AppError('PROVIDER_TIMEOUT');
          return new Promise((_resolve, reject) => {
            releaseProbe = () => reject(new AppError('PROVIDER_TIMEOUT'));
          });
        },
        healthCheck: async () => {
          healthCalls += 1;
          return { ok: true };
        },
      },
      { failureThreshold: 2, openMs: 100, logger, now: () => clock },
    );

    await attempt(provider);
    await attempt(provider);
    clock += 100;

    const probe = attempt(provider);
    const health = await provider.healthCheck();
    expect(health.ok).toBe(false);
    expect(health.detail).toContain('breaker probing');
    expect(healthCalls).toBe(0);

    releaseProbe?.();
    await probe;
  });

  it('reports an open breaker on /healthz without probing the provider', async () => {
    const fixture = setup();
    for (let index = 0; index < 5; index += 1) await attempt(fixture.provider);

    const health = await fixture.provider.healthCheck();
    expect(health.ok).toBe(false);
    expect(health.detail).toContain('breaker open');

    // Past the window it is no longer open, so the real provider answers for itself.
    fixture.advance(30_000);
    fixture.setBroken(false);
    expect((await fixture.provider.healthCheck()).ok).toBe(true);
  });
});
