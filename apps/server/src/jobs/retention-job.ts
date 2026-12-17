/**
 * The daily retention job (Phase 6.9, docs/07 §5).
 *
 * `ENABLE_RETENTION_JOB=true` starts one timer in the server process. Two instances must
 * not both run it (the docs' Redis lock is not implemented, and no Redis dependency is
 * needed for a single-instance deployment). Timers are `unref`'d so they never keep the
 * process alive on their own, and a running pass is never overlapped by the next tick.
 *
 * Failure is logged and retried on the next tick: a retention pass that half-finished is
 * safe, because each step is idempotent.
 */

import type { Logger } from '../logger.js';
import type { RetentionReport, RetentionService } from '../services/retention.js';

const DAY_MS = 24 * 60 * 60 * 1000;

export type RetentionJob = {
  /** Runs one pass now. Returns null when another pass is already running. */
  runNow(): Promise<RetentionReport | null>;
  /** Clears the timer; any pass already in flight is left to finish. */
  stop(): Promise<void>;
};

export function startRetentionJob(deps: {
  service: RetentionService;
  logger: Logger;
  /** Default 24 h. Tests pass a short interval. */
  intervalMs?: number;
  /** Run once at boot (default true), so a fresh local deployment is observable. */
  runOnStart?: boolean;
}): RetentionJob {
  const intervalMs = deps.intervalMs ?? DAY_MS;
  if (intervalMs < 1) throw new Error('retention interval must be at least 1 ms');

  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  let inFlight: Promise<RetentionReport> | null = null;

  const pass = (): Promise<RetentionReport> => {
    inFlight = deps.service.run();
    return inFlight.finally(() => {
      inFlight = null;
    });
  };

  const schedule = (): void => {
    if (stopped) return;
    timer = setTimeout(() => {
      timer = null;
      void pass()
        .catch((error: unknown) => {
          deps.logger.warn('retention.failed', {
            detail: error instanceof Error ? error.message.slice(0, 120) : 'unknown error',
          });
        })
        .finally(() => schedule());
    }, intervalMs);
    // A maintenance timer must never be the reason the process stays up.
    timer.unref?.();
  };

  if (deps.runOnStart !== false) {
    void pass()
      .catch((error: unknown) => {
        deps.logger.warn('retention.failed', {
          detail: error instanceof Error ? error.message.slice(0, 120) : 'unknown error',
        });
      })
      .finally(() => schedule());
  } else {
    schedule();
  }

  return {
    async runNow() {
      if (stopped || inFlight !== null) return null;
      try {
        return await pass();
      } catch (error) {
        deps.logger.warn('retention.failed', {
          detail: error instanceof Error ? error.message.slice(0, 120) : 'unknown error',
        });
        return null;
      }
    },

    async stop() {
      stopped = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    },
  };
}
