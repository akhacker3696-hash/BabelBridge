/**
 * Budget key registry (docs/07 §4, docs/03 §5.4).
 *
 * Periods are encoded in the key, not in the value, so a new month starts from zero
 * without a reset job — and an old key simply expires.
 */

const PREFIX = 'bb:';

/** Keeps last month readable in `/healthz` (docs/07 §5). */
export const USAGE_TTL_SECONDS = 40 * 24 * 60 * 60;
/** One `usage:warning` per user per hour (FR-28). */
export const WARNING_TTL_SECONDS = 60 * 60;

function pad(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

function yearMonth(now: Date): string {
  return `${now.getUTCFullYear()}-${pad(now.getUTCMonth() + 1)}`;
}

function yearMonthDay(now: Date): string {
  return `${yearMonth(now)}-${pad(now.getUTCDate())}`;
}

export function userMonthKey(userId: string, now: Date): string {
  return `${PREFIX}usage:user:${userId}:${yearMonth(now)}`;
}

export function globalDayKey(now: Date): string {
  return `${PREFIX}usage:global:${yearMonthDay(now)}`;
}

export function warningKey(userId: string): string {
  return `${PREFIX}usage:warn:${userId}`;
}

/** First instant of the next UTC month. */
export function userMonthResetsAt(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1, 0, 0, 0, 0));
}

/** Next UTC midnight. */
export function globalDayResetsAt(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0, 0));
}
