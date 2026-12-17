/**
 * The only place in the server that reads process.env (02-RULES §9, 09-DEVOPS §2).
 *
 * Everything is parsed and validated once at boot. A bad environment must stop the
 * process with a readable message, never surface later as a 500.
 */

import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { MAX_FANOUT_LANGS, MAX_MESSAGE_LENGTH, DEFAULT_LANGUAGE } from '@babelbridge/shared';
import { DEFAULT_RATE_LIMITS, type RateLimits } from './security/rate-limit.js';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export type AppEnv = 'local' | 'preview' | 'production';
export type ProviderName = 'deepl' | 'fake';

export type AppConfig = {
  readonly appEnv: AppEnv;
  readonly appOrigin: string;
  readonly host: string;
  readonly port: number;
  /** Reverse-proxy hops trusted for client-IP derivation; 0 means off. */
  readonly trustProxy: number;
  /** Absolute or relative path to the built SPA; undefined means API only. */
  readonly webDist: string | undefined;
  readonly logLevel: LogLevel;
  readonly version: string;
  readonly commit: string;
  readonly databaseUrl: string;
  readonly redisUrl: string;
  readonly jwtSecret: string;
  readonly storeMode: 'postgres' | 'memory';
  readonly provider: ProviderName;
  readonly deeplApiKey: string | undefined;
  readonly deeplApiUrl: string;
  /** Deadline for one provider call (docs/03 §5.3). */
  readonly providerTimeoutMs: number;
  /** Circuit breaker knobs (docs/03 §5.3, C-16). */
  readonly breaker: {
    readonly failureThreshold: number;
    readonly openMs: number;
  };
  readonly budget: {
    readonly guestMonthlyChars: number;
    readonly userMonthlyChars: number;
    readonly globalDailyChars: number;
  };
  readonly limits: {
    readonly maxMessageLength: number;
    readonly maxFanoutLangs: number;
    readonly messageRetentionDays: number;
  };
  /** From docs/05 §5, validated in one place and shared by REST and the socket layer. */
  readonly rateLimits: RateLimits;
  readonly enableRetentionJob: boolean;
  readonly defaultLanguage: string;
};

export class ConfigError extends Error {
  readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    super(`Invalid environment configuration:\n${issues.map((issue) => `  - ${issue}`).join('\n')}`);
    this.name = 'ConfigError';
    this.issues = issues;
  }
}

/** Published in docker-compose.yml, so it is not a secret and must never reach production. */
const LOCAL_DATABASE_PASSWORD = 'babel_local_only';

const PLACEHOLDER_SECRETS = new Set([
  'replace-me-with-32-plus-random-bytes',
  'changeme',
  'change-me',
  'secret',
  'development',
  'test',
  'password',
]);

const booleanFromString = z
  .enum(['true', 'false'])
  .transform((value) => value === 'true');

/** A connection string's password, or '' when it has none (or cannot be parsed). */
function urlPassword(value: string): string {
  try {
    return new URL(value).password;
  } catch {
    return '';
  }
}

function positiveInt(max: number, label: string) {
  return z.coerce
    .number({ invalid_type_error: `${label} must be a number.` })
    .int(`${label} must be a whole number.`)
    .positive(`${label} must be greater than zero.`)
    .max(max, `${label} must be at most ${max}.`);
}

const EnvSchema = z
  .object({
    APP_ENV: z.enum(['local', 'preview', 'production']).default('local'),
    APP_ORIGIN: z
      .string()
      .url('APP_ORIGIN must be an absolute URL, e.g. http://localhost:5173')
      .refine((value) => !value.endsWith('/'), 'APP_ORIGIN must not end with a slash.')
      .refine(
        (value) => new URL(value).pathname === '/',
        'APP_ORIGIN must be an origin only (no path).',
      )
      .default('http://localhost:5173'),
    HOST: z.string().min(1).default('127.0.0.1'),
    PORT: z.coerce.number().int().min(1).max(65535).default(3001),
    // Trusted reverse-proxy hops for per-IP limits. 0 (default) ignores X-Forwarded-For,
    // so a direct client cannot spoof its IP. Set 1 behind one proxy (Render, nginx).
    TRUST_PROXY: z.coerce
      .number()
      .int('TRUST_PROXY must be a whole number.')
      .min(0, 'TRUST_PROXY must be 0 or more.')
      .max(10, 'TRUST_PROXY must be at most 10.')
      .default(0),
    // Built SPA folder served from the same origin; unset in local API-only runs.
    WEB_DIST: z.string().min(1).optional(),
    LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
    APP_VERSION: z.string().min(1).default('0.1.0'),
    APP_COMMIT: z.string().min(1).default('dev'),

    DATABASE_URL: z
      .string()
      .min(1, 'DATABASE_URL is required (see .env.example).')
      .refine(
        (value) => value.startsWith('postgresql://') || value.startsWith('postgres://'),
        'DATABASE_URL must be a postgresql:// connection string.',
      ),
    REDIS_URL: z
      .string()
      .min(1, 'REDIS_URL is required (see .env.example).')
      .refine(
        (value) => value.startsWith('redis://') || value.startsWith('rediss://'),
        'REDIS_URL must be a redis:// or rediss:// connection string.',
      ),
    JWT_SECRET: z
      .string()
      .min(32, 'JWT_SECRET must be at least 32 characters. Generate one with: openssl rand -base64 48')
      .refine(
        (value) => !PLACEHOLDER_SECRETS.has(value.trim().toLowerCase()),
        'JWT_SECRET is still a placeholder. Generate a real secret (openssl rand -base64 48).',
      ),

    /** `memory` is a local-only convenience for machines without Docker (docs/09 §9). */
    STORE: z.enum(['postgres', 'memory']).default('postgres'),

    // DeepL is the only real translator; `fake` stays for tests and offline work.
    PROVIDER: z.enum(['deepl', 'fake']).default('fake'),
    DEEPL_API_KEY: z.string().optional(),
    DEEPL_API_URL: z.string().url().default('https://api-free.deepl.com'),

    PROVIDER_TIMEOUT_MS: positiveInt(30_000, 'PROVIDER_TIMEOUT_MS').default(2_500),
    PROVIDER_BREAKER_FAILURES: positiveInt(100, 'PROVIDER_BREAKER_FAILURES').default(5),
    PROVIDER_BREAKER_OPEN_MS: positiveInt(600_000, 'PROVIDER_BREAKER_OPEN_MS').default(30_000),

    MAX_FANOUT_LANGS: positiveInt(20, 'MAX_FANOUT_LANGS').default(MAX_FANOUT_LANGS),
    MAX_MESSAGE_LENGTH: positiveInt(MAX_MESSAGE_LENGTH, 'MAX_MESSAGE_LENGTH').default(
      MAX_MESSAGE_LENGTH,
    ),
    BUDGET_GUEST_MONTHLY_CHARS: positiveInt(100_000_000, 'BUDGET_GUEST_MONTHLY_CHARS').default(20_000),
    BUDGET_USER_MONTHLY_CHARS: positiveInt(100_000_000, 'BUDGET_USER_MONTHLY_CHARS').default(50_000),
    BUDGET_GLOBAL_DAILY_CHARS: positiveInt(1_000_000_000, 'BUDGET_GLOBAL_DAILY_CHARS').default(500_000),
    MESSAGE_RETENTION_DAYS: positiveInt(3650, 'MESSAGE_RETENTION_DAYS').default(30),
    ENABLE_RETENTION_JOB: booleanFromString.default('false'),
  })
  .superRefine((env, ctx) => {
    const fail = (path: string, message: string): void => {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [path], message });
    };

    if (env.PROVIDER === 'deepl' && (env.DEEPL_API_KEY ?? '').trim() === '') {
      fail('DEEPL_API_KEY', 'PROVIDER=deepl requires DEEPL_API_KEY. Use PROVIDER=fake to work without a key.');
    }

    if (env.APP_ENV !== 'production') return;

    if (env.APP_ORIGIN.startsWith('http://')) {
      fail('APP_ORIGIN', 'APP_ORIGIN must use https in production.');
    }
    if (env.JWT_SECRET.startsWith('local-dev-only')) {
      fail('JWT_SECRET', 'JWT_SECRET is the local development value. Generate a real secret for production.');
    }
    if (env.STORE === 'memory') {
      fail('STORE', 'STORE=memory keeps nothing after a restart. Use STORE=postgres in production.');
    }

    // C-21: a datastore reachable without a credential is the classic hosted-app leak.
    if (urlPassword(env.REDIS_URL) === '') {
      fail('REDIS_URL', 'REDIS_URL must carry a password in production (redis://:password@host:6379/0).');
    }
    if (env.REDIS_URL.includes(LOCAL_DATABASE_PASSWORD)) {
      fail('REDIS_URL', 'REDIS_URL uses the published local password. Set a real one for production.');
    }
    if (env.DATABASE_URL.includes(LOCAL_DATABASE_PASSWORD)) {
      fail('DATABASE_URL', 'DATABASE_URL uses the published local password. Set a real one for production.');
    }
  });

/**
 * Load `.env` from the repo root when it exists. Node's own loader, so there is no
 * dotenv dependency and no parsing surprises with inline comments.
 * Values already present in the process environment win.
 */
export function loadDotEnv(): void {
  // apps/server/src/config.ts and apps/server/dist/config.js are both three levels
  // below the repository root.
  const path = fileURLToPath(new URL('../../../.env', import.meta.url));
  if (!existsSync(path)) return;
  try {
    process.loadEnvFile(path);
  } catch {
    // A malformed .env must not be silently ignored; the config check below reports
    // the missing values with a readable message.
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    throw new ConfigError(
      parsed.error.issues.map((issue) => {
        const path = issue.path.join('.');
        return path === '' ? issue.message : `${path}: ${issue.message}`;
      }),
    );
  }

  const value = parsed.data;

  return {
    appEnv: value.APP_ENV,
    appOrigin: value.APP_ORIGIN,
    host: value.HOST,
    port: value.PORT,
    trustProxy: value.TRUST_PROXY,
    webDist: value.WEB_DIST,
    logLevel: value.LOG_LEVEL,
    version: value.APP_VERSION,
    commit: value.APP_COMMIT,
    databaseUrl: value.DATABASE_URL,
    redisUrl: value.REDIS_URL,
    jwtSecret: value.JWT_SECRET,
    storeMode: value.STORE,
    provider: value.PROVIDER,
    deeplApiKey: value.DEEPL_API_KEY,
    deeplApiUrl: value.DEEPL_API_URL,
    providerTimeoutMs: value.PROVIDER_TIMEOUT_MS,
    breaker: {
      failureThreshold: value.PROVIDER_BREAKER_FAILURES,
      openMs: value.PROVIDER_BREAKER_OPEN_MS,
    },
    budget: {
      guestMonthlyChars: value.BUDGET_GUEST_MONTHLY_CHARS,
      userMonthlyChars: value.BUDGET_USER_MONTHLY_CHARS,
      globalDailyChars: value.BUDGET_GLOBAL_DAILY_CHARS,
    },
    limits: {
      maxMessageLength: value.MAX_MESSAGE_LENGTH,
      maxFanoutLangs: value.MAX_FANOUT_LANGS,
      messageRetentionDays: value.MESSAGE_RETENTION_DAYS,
    },
    enableRetentionJob: value.ENABLE_RETENTION_JOB,
    defaultLanguage: DEFAULT_LANGUAGE,
    rateLimits: DEFAULT_RATE_LIMITS,
  };
}
