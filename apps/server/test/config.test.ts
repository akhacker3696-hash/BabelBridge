import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../src/config.js';

const baseEnv = {
  DATABASE_URL: 'postgresql://babel:babel_local_only@localhost:5432/babelbridge',
  REDIS_URL: 'redis://:babel_local_only@localhost:6379/0',
  JWT_SECRET: 'local-dev-only-3f9c1a7e5b2d8c4f6a0e9b7d5c3a1f8e',
} as const;

function messageFor(env: Record<string, string | undefined>, key: string): string {
  try {
    loadConfig(env as NodeJS.ProcessEnv);
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    const issues = (error as ConfigError).issues.join('\n');
    expect(issues).toContain(key);
    return issues;
  }
  throw new Error(`expected loadConfig to fail when ${key} is invalid`);
}

describe('loadConfig', () => {
  it('applies safe defaults with only the required variables present', () => {
    const config = loadConfig(baseEnv as NodeJS.ProcessEnv);

    expect(config.appEnv).toBe('local');
    expect(config.host).toBe('127.0.0.1');
    expect(config.port).toBe(3001);
    expect(config.provider).toBe('fake');
    expect(config.appOrigin).toBe('http://localhost:5173');
    expect(config.limits.maxMessageLength).toBe(2000);
    expect(config.limits.maxFanoutLangs).toBe(5);
    expect(config.budget.globalDailyChars).toBe(500_000);
    expect(config.enableRetentionJob).toBe(false);
    // NFR-02 / docs/03 §5.3: 2.5 s and 5 failures / 30 s unless overridden.
    expect(config.providerTimeoutMs).toBe(2_500);
    expect(config.breaker).toEqual({ failureThreshold: 5, openMs: 30_000 });
    expect(config.trustProxy).toBe(0);
    expect(config.webDist).toBeUndefined();
  });

  it('coerces numbers and booleans from strings', () => {
    const config = loadConfig({
      ...baseEnv,
      PORT: '4100',
      MAX_FANOUT_LANGS: '3',
      ENABLE_RETENTION_JOB: 'true',
    } as NodeJS.ProcessEnv);

    expect(config.port).toBe(4100);
    expect(config.limits.maxFanoutLangs).toBe(3);
    expect(config.enableRetentionJob).toBe(true);
  });

  it('fails when DATABASE_URL is missing', () => {
    const { DATABASE_URL: _omitted, ...withoutDb } = baseEnv;
    messageFor(withoutDb, 'DATABASE_URL');
  });

  it('rejects a non-postgres DATABASE_URL', () => {
    messageFor({ ...baseEnv, DATABASE_URL: 'mysql://localhost/db' }, 'DATABASE_URL');
  });

  it('fails when REDIS_URL is missing', () => {
    const { REDIS_URL: _omitted, ...withoutRedis } = baseEnv;
    messageFor(withoutRedis, 'REDIS_URL');
  });

  it('rejects a short JWT_SECRET', () => {
    messageFor({ ...baseEnv, JWT_SECRET: 'too-short' }, 'JWT_SECRET');
  });

  it('rejects a placeholder JWT_SECRET', () => {
    messageFor(
      { ...baseEnv, JWT_SECRET: 'replace-me-with-32-plus-random-bytes' },
      'JWT_SECRET',
    );
  });

  it('refuses the local dev secret in production', () => {
    messageFor({ ...baseEnv, APP_ENV: 'production' }, 'JWT_SECRET');
  });

  it('requires a key when PROVIDER=deepl', () => {
    messageFor({ ...baseEnv, PROVIDER: 'deepl' }, 'DEEPL_API_KEY');
  });

  it('accepts PROVIDER=deepl with a key', () => {
    const config = loadConfig({ ...baseEnv, PROVIDER: 'deepl', DEEPL_API_KEY: 'abc:fx' } as NodeJS.ProcessEnv);
    expect(config.provider).toBe('deepl');
  });

  it('accepts only PROVIDER=deepl or fake: google and selfhosted are gone', () => {
    messageFor({ ...baseEnv, PROVIDER: 'google' }, 'PROVIDER');
    messageFor({ ...baseEnv, PROVIDER: 'selfhosted' }, 'PROVIDER');
  });

  it('rejects a trailing slash on APP_ORIGIN', () => {
    messageFor({ ...baseEnv, APP_ORIGIN: 'http://localhost:5173/' }, 'APP_ORIGIN');
  });

  it('rejects a non-URL APP_ORIGIN', () => {
    messageFor({ ...baseEnv, APP_ORIGIN: 'localhost:5173' }, 'APP_ORIGIN');
  });

  it('requires https for APP_ORIGIN in production', () => {
    messageFor(
      {
        ...baseEnv,
        APP_ENV: 'production',
        APP_ORIGIN: 'http://babelbridge.example',
        JWT_SECRET: 'a-real-production-secret-with-enough-entropy-9f2b7c',
      },
      'APP_ORIGIN',
    );
  });

  it('rejects an out-of-range port', () => {
    messageFor({ ...baseEnv, PORT: '70000' }, 'PORT');
  });

  it('rejects a zero budget', () => {
    messageFor({ ...baseEnv, BUDGET_GLOBAL_DAILY_CHARS: '0' }, 'BUDGET_GLOBAL_DAILY_CHARS');
  });

  it('takes breaker and timeout knobs from the environment', () => {
    const config = loadConfig({
      ...baseEnv,
      PROVIDER_TIMEOUT_MS: '4000',
      PROVIDER_BREAKER_FAILURES: '3',
      PROVIDER_BREAKER_OPEN_MS: '9000',
    } as NodeJS.ProcessEnv);

    expect(config.providerTimeoutMs).toBe(4_000);
    expect(config.breaker).toEqual({ failureThreshold: 3, openMs: 9_000 });
  });

  it('rejects a zero timeout', () => {
    messageFor({ ...baseEnv, PROVIDER_TIMEOUT_MS: '0' }, 'PROVIDER_TIMEOUT_MS');
  });

  it('takes proxy hops and the web bundle path from the environment', () => {
    const config = loadConfig({
      ...baseEnv,
      TRUST_PROXY: '1',
      WEB_DIST: '/app/web',
    } as NodeJS.ProcessEnv);

    expect(config.trustProxy).toBe(1);
    expect(config.webDist).toBe('/app/web');
  });

  it('rejects an invalid TRUST_PROXY', () => {
    messageFor({ ...baseEnv, TRUST_PROXY: '-1' }, 'TRUST_PROXY');
    messageFor({ ...baseEnv, TRUST_PROXY: '11' }, 'TRUST_PROXY');
    messageFor({ ...baseEnv, TRUST_PROXY: 'one' }, 'TRUST_PROXY');
  });

  describe('production datastore exposure (C-21)', () => {
    const production = {
      ...baseEnv,
      APP_ENV: 'production',
      APP_ORIGIN: 'https://babelbridge.example',
      JWT_SECRET: 'a-real-production-secret-with-enough-entropy-9f2b7c',
      DATABASE_URL: 'postgresql://babel:real-db-password@db:5432/babelbridge',
      REDIS_URL: 'redis://:real-redis-password@redis:6379/0',
    };

    it('accepts real credentials', () => {
      const config = loadConfig(production as NodeJS.ProcessEnv);
      expect(config.appEnv).toBe('production');
    });

    it('refuses a Redis URL without a password', () => {
      messageFor({ ...production, REDIS_URL: 'redis://redis:6379/0' }, 'REDIS_URL');
    });

    it('refuses the published local Redis password', () => {
      messageFor(
        { ...production, REDIS_URL: 'redis://:babel_local_only@redis:6379/0' },
        'REDIS_URL',
      );
    });

    it('refuses the published local database password', () => {
      messageFor(
        { ...production, DATABASE_URL: 'postgresql://babel:babel_local_only@db:5432/babelbridge' },
        'DATABASE_URL',
      );
    });
  });
});
