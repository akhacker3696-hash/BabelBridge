/**
 * Graceful shutdown (NFR-11, docs/03 §8).
 *
 * A deploy mid-conversation must lose nothing and must not look like a network fault:
 *
 *   1. tell every socket the server is restarting, so the client shows "Updating…"
 *      instead of "Reconnecting…" (docs/06 §3.4 `system:notice`, docs/12);
 *   2. stop accepting new HTTP connections;
 *   3. wait for sends that already started persisting, bounded by `drainMs`;
 *   4. close sockets, then let the HTTP close finish;
 *   5. release Redis and the store, then exit 0.
 *
 * Everything is injected so this runs in a test in milliseconds and never calls
 * `process.exit` from inside a module.
 */

import type { Logger } from './logger.js';
import type { InFlightTracker } from './util/in-flight.js';

export type ShutdownDeps = {
  readonly logger: Logger;
  readonly inFlight: InFlightTracker;
  /** Emits `system:notice` with `SERVER_RESTARTING` to every connected socket. */
  readonly notifyRestarting: () => void;
  /** Resolves when the HTTP listener has no connections left. */
  readonly closeHttp: () => Promise<void>;
  /** Stops the retry queue and closes the Socket.IO server (and its sockets). */
  readonly closeRealtime: () => Promise<void>;
  readonly releaseDependencies: () => readonly Promise<unknown>[];
  readonly exit: (code: number) => void;
  /** Deadline for in-flight sends. Default 3 s. */
  readonly drainMs?: number;
  /** Hard stop. Default 5 s, matching docs/03 §8. */
  readonly forceMs?: number;
};

const DEFAULT_DRAIN_MS = 3_000;
const DEFAULT_FORCE_MS = 5_000;

export function createShutdown(deps: ShutdownDeps): (signal: string) => void {
  const drainMs = deps.drainMs ?? DEFAULT_DRAIN_MS;
  const forceMs = deps.forceMs ?? DEFAULT_FORCE_MS;
  let started = false;

  /** A failed close is worth a line, never a second failure on the way out. */
  const logCloseFailure = (stage: string, error: unknown): void => {
    deps.logger.error('shutdown.close_failed', {
      stage,
      detail: error instanceof Error ? error.message.slice(0, 120) : 'unknown error',
    });
  };

  return (signal: string): void => {
    // Two signals (or a container sending both) must not run the sequence twice.
    if (started) return;
    started = true;
    deps.logger.info('shutdown.begin', { signal, inFlight: deps.inFlight.size() });

    // Deliberately not unref'd: the hard stop must end the process, not wait for an
    // empty event loop to exit 0 while sockets are still open.
    const force = setTimeout(() => {
      deps.logger.error('shutdown.forced', { afterMs: forceMs });
      deps.exit(1);
    }, forceMs);

    void (async () => {
      deps.notifyRestarting();

      // Start the HTTP close first: it stops accepting while sends still drain.
      const httpClosed = deps.closeHttp();

      const drained = await deps.inFlight.drainWithin(drainMs);
      if (!drained) {
        deps.logger.warn('shutdown.drain_timeout', {
          afterMs: drainMs,
          inFlight: deps.inFlight.size(),
        });
      }

      await deps.closeRealtime().catch((error: unknown) => logCloseFailure('realtime', error));
      await httpClosed.catch((error: unknown) => logCloseFailure('http', error));

      for (const result of await Promise.allSettled(deps.releaseDependencies())) {
        if (result.status === 'rejected') logCloseFailure('dependency', result.reason);
      }

      clearTimeout(force);
      deps.logger.info('shutdown.complete', { drained });
      deps.exit(0);
    })();
  };
}
