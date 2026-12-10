import { describe, expect, it } from 'vitest';
import { buildHealthReport } from '../src/http/health.js';
import type { HealthInput } from '../src/http/health.js';

const baseInput: HealthInput = {
  appEnv: 'local',
  version: '0.1.0',
  commit: 'test',
  uptimeSec: 12.6,
  store: 'postgres',
  db: { ok: true },
  redis: { ok: true },
  providers: [{ name: 'fake', ok: true, detail: 'deterministic fake, no network' }],
  budget: { globalUsedToday: 120, globalCap: 500_000 },
  limits: { maxMessageLength: 2000, maxFanoutLangs: 5, sendPer10s: 10 },
};

describe('buildHealthReport', () => {
  it('is ok and ready when every dependency is up', () => {
    const result = buildHealthReport(baseInput);

    expect(result.body.status).toBe('ok');
    expect(result.ready).toBe(true);
    expect(result.httpStatus).toBe(200);
    expect(result.body.db).toBe('ok');
    expect(result.body.redis).toBe('ok');
    expect(result.body.uptimeSec).toBe(13);
  });

  it('is degraded and NOT ready when Postgres is down', () => {
    const result = buildHealthReport({ ...baseInput, db: { ok: false, detail: 'connection refused' } });

    expect(result.body.status).toBe('degraded');
    expect(result.body.db).toBe('down');
    expect(result.ready).toBe(false);
    expect(result.httpStatus).toBe(503);
  });

  it('is degraded and NOT ready when Redis is down', () => {
    const result = buildHealthReport({ ...baseInput, redis: { ok: false, detail: 'ping timeout' } });

    expect(result.ready).toBe(false);
    expect(result.httpStatus).toBe(503);
    expect(result.body.redis).toBe('down');
  });

  it('stays ready when only the provider is down, because the app degrades honestly', () => {
    const result = buildHealthReport({
      ...baseInput,
      providers: [{ name: 'deepl', ok: false, detail: 'quota exceeded' }],
    });

    expect(result.body.status).toBe('degraded');
    expect(result.ready).toBe(true);
    expect(result.httpStatus).toBe(200);
    expect(result.body.providers.deepl).toEqual({ ok: false, detail: 'quota exceeded' });
  });

  it('keeps provider details out of the key ordering assumptions', () => {
    const result = buildHealthReport({
      ...baseInput,
      providers: [
        { name: 'deepl', ok: true },
        { name: 'google', ok: false, detail: 'no credentials' },
      ],
    });

    expect(Object.keys(result.body.providers).sort()).toEqual(['deepl', 'google']);
  });

  it('exposes operational limits outside production only', () => {
    expect(buildHealthReport(baseInput).body.limits).toBeDefined();
    expect(buildHealthReport({ ...baseInput, appEnv: 'production' }).body.limits).toBeUndefined();
  });

  it('never reports a negative uptime', () => {
    expect(buildHealthReport({ ...baseInput, uptimeSec: -5 }).body.uptimeSec).toBe(0);
  });
});
