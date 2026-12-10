/**
 * Health assembly, kept pure so it is testable without a database (08-TESTING).
 *
 * Liveness  (/healthz): the process can answer. Always 200 while the handler runs.
 * Readiness (/readyz):  this instance can serve. Requires Postgres + Redis.
 *
 * A provider outage is *not* unready: the app degrades to delivering originals
 * (03-ARCHITECTURE §8) and must stay in the load balancer's rotation.
 */

import type { AppEnv } from '../config.js';

export type DependencyState = {
  readonly ok: boolean;
  readonly detail?: string;
};

export type ProviderHealth = DependencyState & { readonly name: string };

export type StoreMode = 'postgres' | 'memory';

export type HealthBody = {
  readonly status: 'ok' | 'degraded';
  readonly version: string;
  readonly commit: string;
  readonly uptimeSec: number;
  /** `memory` means nothing survives a restart; never true in production. */
  readonly store: StoreMode;
  readonly db: 'ok' | 'down';
  readonly redis: 'ok' | 'down';
  readonly providers: Record<string, { ok: boolean; detail?: string }>;
  readonly budget: { globalUsedToday: number | null; globalCap: number };
  readonly limits?: Record<string, number>;
};

export type HealthInput = {
  readonly appEnv: AppEnv;
  readonly version: string;
  readonly commit: string;
  readonly uptimeSec: number;
  readonly store: StoreMode;
  readonly db: DependencyState;
  readonly redis: DependencyState;
  readonly providers: readonly ProviderHealth[];
  readonly budget: { readonly globalUsedToday: number | null; readonly globalCap: number };
  readonly limits: {
    readonly maxMessageLength: number;
    readonly maxFanoutLangs: number;
    readonly sendPer10s?: number;
  };
};

export type HealthResult = {
  readonly body: HealthBody;
  readonly ready: boolean;
  readonly httpStatus: 200 | 503;
};

function stateOf(state: DependencyState): { ok: boolean; detail?: string } {
  return state.detail === undefined
    ? { ok: state.ok }
    : { ok: state.ok, detail: state.detail };
}

export function buildHealthReport(input: HealthInput): HealthResult {
  const ready = input.db.ok && input.redis.ok;

  const providers: Record<string, { ok: boolean; detail?: string }> = {};
  for (const provider of input.providers) {
    providers[provider.name] = stateOf(provider);
  }

  const degraded = !ready || input.providers.some((provider) => !provider.ok);

  const body: HealthBody = {
    status: degraded ? 'degraded' : 'ok',
    version: input.version,
    commit: input.commit,
    uptimeSec: Math.max(0, Math.round(input.uptimeSec)),
    store: input.store,
    db: input.db.ok ? 'ok' : 'down',
    redis: input.redis.ok ? 'ok' : 'down',
    providers,
    budget: {
      globalUsedToday: input.budget.globalUsedToday,
      globalCap: input.budget.globalCap,
    },
    // Operational detail is useful in dev and noise in production (09-DEVOPS §1).
    ...(input.appEnv === 'production'
      ? {}
      : {
          limits: {
            maxMessageLength: input.limits.maxMessageLength,
            maxFanoutLangs: input.limits.maxFanoutLangs,
            ...(input.limits.sendPer10s === undefined
              ? {}
              : { sendPer10s: input.limits.sendPer10s }),
          },
        }),
  };

  return {
    body,
    ready,
    httpStatus: ready ? 200 : 503,
  };
}
