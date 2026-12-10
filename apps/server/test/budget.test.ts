/**
 * Budget rules (FR-28, 05-SECURITY C-15).
 *
 * These are cost-control assertions, so they check boundaries (exactly at the cap, one
 * character past it) rather than representative values: the whole point is that the
 * limit cannot be crossed by a rounding accident.
 */

import { describe, expect, it } from 'vitest';
import { createMemoryUsageCounter, parseUsage } from '../src/budget/counter.js';
import {
  USAGE_TTL_SECONDS,
  WARNING_TTL_SECONDS,
  globalDayKey,
  globalDayResetsAt,
  userMonthKey,
  userMonthResetsAt,
  warningKey,
} from '../src/budget/keys.js';
import { createBudgetService, type BudgetLimits } from '../src/budget/service.js';
import { createLogger } from '../src/logger.js';

const logger = createLogger({ level: 'error', sink: () => undefined });

const LIMITS: BudgetLimits = {
  guestMonthlyChars: 20_000,
  userMonthlyChars: 50_000,
  globalDailyChars: 500_000,
};

function setup(overrides: Partial<BudgetLimits> = {}) {
  let current = new Date('2026-12-01T10:00:00.000Z');
  const counter = createMemoryUsageCounter(() => current.getTime());
  const budget = createBudgetService({
    counter,
    limits: { ...LIMITS, ...overrides },
    logger,
    clock: () => current,
  });

  return {
    budget,
    counter,
    at: () => current,
    advance: (ms: number): void => {
      current = new Date(current.getTime() + ms);
    },
  };
}

describe('budget keys', () => {
  it('scopes the user counter to the UTC month and the global counter to the UTC day', () => {
    const at = new Date('2026-12-01T23:30:00.000Z');

    expect(userMonthKey('u1', at)).toBe('bb:usage:user:u1:2026-12');
    expect(globalDayKey(at)).toBe('bb:usage:global:2026-12-01');
    expect(warningKey('u1')).toBe('bb:usage:warn:u1');
  });

  it('resets the month on the 1st and the day at UTC midnight', () => {
    const at = new Date('2026-12-31T23:59:59.000Z');

    expect(userMonthResetsAt(at).toISOString()).toBe('2027-01-01T00:00:00.000Z');
    expect(globalDayResetsAt(at).toISOString()).toBe('2027-01-01T00:00:00.000Z');
  });
});

describe('canSpend', () => {
  it('allows exactly the cap and refuses one character past it', async () => {
    const { budget } = setup({ userMonthlyChars: 100 });

    await expect(budget.canSpend({ userId: 'u1', isGuest: false, chars: 100 })).resolves.toEqual({
      allowed: true,
    });

    await budget.record({ userId: 'u1', chars: 100 });
    const denied = await budget.canSpend({ userId: 'u1', isGuest: false, chars: 1 });

    expect(denied).toEqual({
      allowed: false,
      scope: 'user',
      usedChars: 100,
      capChars: 100,
      resetsAt: '2027-01-01T00:00:00.000Z',
    });
  });

  it('caps guests lower than registered users', async () => {
    const { budget } = setup();

    await budget.record({ userId: 'guest', chars: 20_000 });
    await budget.record({ userId: 'member', chars: 20_000 });

    expect((await budget.canSpend({ userId: 'guest', isGuest: true, chars: 1 })).allowed).toBe(false);
    expect((await budget.canSpend({ userId: 'member', isGuest: false, chars: 1 })).allowed).toBe(
      true,
    );
    expect((await budget.canSpend({ userId: 'member', isGuest: false, chars: 30_001 })).allowed).toBe(
      false,
    );
  });

  it('checks the daily global cap before the monthly user cap', async () => {
    const { budget } = setup({ globalDailyChars: 100 });

    // Somebody else already spent the day's allowance.
    await budget.record({ userId: 'other', chars: 100 });

    const denied = await budget.canSpend({ userId: 'u1', isGuest: false, chars: 5 });

    expect(denied.allowed).toBe(false);
    expect(denied.allowed === false ? denied.scope : null).toBe('global');
    expect(denied.allowed === false ? denied.resetsAt : null).toBe('2026-12-02T00:00:00.000Z');
  });

  it('treats empty text as free', async () => {
    const { budget } = setup({ userMonthlyChars: 1 });
    await budget.record({ userId: 'u1', chars: 1 });

    await expect(budget.canSpend({ userId: 'u1', isGuest: false, chars: 0 })).resolves.toEqual({
      allowed: true,
    });
  });
});

describe('record', () => {
  it('increments the user and global counters together', async () => {
    const { budget } = setup();

    await budget.record({ userId: 'u1', chars: 30 });
    await budget.record({ userId: 'u1', chars: 12 });

    await expect(budget.usage({ userId: 'u1', isGuest: false })).resolves.toEqual({
      monthUsedChars: 42,
      monthCapChars: 50_000,
      globalUsedChars: 42,
      globalCapChars: 500_000,
    });
    await expect(budget.globalUsedToday()).resolves.toBe(42);
  });

  it('ignores zero and negative spends', async () => {
    const { budget } = setup();

    await budget.record({ userId: 'u1', chars: 0 });
    await budget.record({ userId: 'u1', chars: -10 });

    await expect(budget.usage({ userId: 'u1', isGuest: false })).resolves.toMatchObject({
      monthUsedChars: 0,
      globalUsedChars: 0,
    });
  });

  it('starts a fresh month from zero without a reset job', async () => {
    const { budget, advance } = setup();

    await budget.record({ userId: 'u1', chars: 500 });
    advance(31 * 24 * 60 * 60 * 1000); // 2026-12-01 → 2027-01-01

    await expect(budget.usage({ userId: 'u1', isGuest: false })).resolves.toMatchObject({
      monthUsedChars: 0,
      globalUsedChars: 0,
    });
  });
});

describe('claimWarning', () => {
  it('stays quiet below 80 %', async () => {
    const { budget } = setup({ userMonthlyChars: 100 });
    await budget.record({ userId: 'u1', chars: 79 });

    await expect(budget.claimWarning({ userId: 'u1', isGuest: false })).resolves.toBeNull();
  });

  it('warns at 80 % with the reset time', async () => {
    const { budget } = setup({ userMonthlyChars: 100 });
    await budget.record({ userId: 'u1', chars: 80 });

    await expect(budget.claimWarning({ userId: 'u1', isGuest: false })).resolves.toEqual({
      scope: 'user',
      usedChars: 80,
      capChars: 100,
      resetsAt: '2027-01-01T00:00:00.000Z',
    });
  });

  it('warns at most once per user per hour', async () => {
    const { budget, advance } = setup({ userMonthlyChars: 100 });
    await budget.record({ userId: 'u1', chars: 80 });

    expect(await budget.claimWarning({ userId: 'u1', isGuest: false })).not.toBeNull();
    await budget.record({ userId: 'u1', chars: 5 });
    expect(await budget.claimWarning({ userId: 'u1', isGuest: false })).toBeNull();

    advance(WARNING_TTL_SECONDS * 1000);
    expect(await budget.claimWarning({ userId: 'u1', isGuest: false })).not.toBeNull();
  });

  it('does not let one user silence the warning for another', async () => {
    const { budget } = setup({ userMonthlyChars: 100 });
    await budget.record({ userId: 'u1', chars: 80 });
    await budget.record({ userId: 'u2', chars: 80 });

    expect(await budget.claimWarning({ userId: 'u1', isGuest: false })).not.toBeNull();
    expect(await budget.claimWarning({ userId: 'u2', isGuest: false })).not.toBeNull();
  });

  it('reports the global scope when the day is nearly spent', async () => {
    const { budget } = setup({ globalDailyChars: 100 });
    await budget.record({ userId: 'someone-else', chars: 90 });

    const warning = await budget.claimWarning({ userId: 'u1', isGuest: false });

    expect(warning).toEqual({
      scope: 'global',
      usedChars: 90,
      capChars: 100,
      resetsAt: '2026-12-02T00:00:00.000Z',
    });
  });
});

describe('usage counter', () => {
  it('expires period keys instead of leaking them', async () => {
    let nowMs = Date.parse('2026-12-01T10:00:00.000Z');
    const counter = createMemoryUsageCounter(() => nowMs);

    await counter.add('k', 10, USAGE_TTL_SECONDS);
    expect(await counter.read('k')).toBe(10);

    nowMs += USAGE_TTL_SECONDS * 1000 + 1;
    expect(await counter.read('k')).toBe(0);
  });

  it('adds rather than replaces, and returns the running total', async () => {
    const counter = createMemoryUsageCounter();

    await expect(counter.add('k', 5, 60)).resolves.toBe(5);
    await expect(counter.add('k', 7, 60)).resolves.toBe(12);
    await expect(counter.read('k')).resolves.toBe(12);
  });

  it('claims a marker key exactly once', async () => {
    const counter = createMemoryUsageCounter();

    await expect(counter.claim('m', 60)).resolves.toBe(true);
    await expect(counter.claim('m', 60)).resolves.toBe(false);
  });

  it('reads corrupt values as zero', () => {
    expect(parseUsage('12')).toBe(12);
    expect(parseUsage(7)).toBe(7);
    expect(parseUsage('-3')).toBe(0);
    expect(parseUsage('not-a-number')).toBe(0);
    expect(parseUsage(null)).toBe(0);
    expect(parseUsage(undefined)).toBe(0);
  });
});
