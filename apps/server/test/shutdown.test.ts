/**
 * Graceful shutdown (NFR-11, task 4.7).
 *
 * Proves the ordering a deploy depends on: clients are told first, an in-flight send
 * finishes before sockets close, and a hung close cannot hold the process forever.
 */

import { describe, expect, it, vi } from 'vitest';
import { createLogger } from '../src/logger.js';
import { createShutdown, type ShutdownDeps } from '../src/shutdown.js';
import { createInFlightTracker } from '../src/util/in-flight.js';

const logger = createLogger({ level: 'error', sink: () => undefined });

type Harness = {
  events: string[];
  tracker: ReturnType<typeof createInFlightTracker>;
  shutdown: (signal: string) => void;
  exitCode: () => number | null;
};

function harness(overrides: Partial<ShutdownDeps> = {}): Harness {
  const events: string[] = [];
  const tracker = createInFlightTracker();
  let exitCode: number | null = null;

  const shutdown = createShutdown({
    logger,
    inFlight: tracker,
    notifyRestarting: () => events.push('notify'),
    closeHttp: async () => {
      events.push('http');
    },
    closeRealtime: async () => {
      events.push('realtime');
    },
    releaseDependencies: () => {
      events.push('release');
      return [];
    },
    exit: (code) => {
      exitCode = code;
      events.push(`exit:${code}`);
    },
    drainMs: 50,
    forceMs: 500,
    ...overrides,
  });

  return { events, tracker, shutdown, exitCode: () => exitCode };
}

describe('createShutdown', () => {
  it('tells clients, drains a persistence that is still running, then closes', async () => {
    const test = harness();
    const done = test.tracker.begin();

    test.shutdown('SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 20));

    // The send is still persisting, so the sockets must still be open.
    expect(test.events).toContain('notify');
    expect(test.events).not.toContain('realtime');
    expect(test.exitCode()).toBeNull();

    done();
    await vi.waitFor(() => expect(test.exitCode()).toBe(0));
    expect(test.events).toEqual(['notify', 'http', 'realtime', 'release', 'exit:0']);
  });

  it('proceeds after the drain deadline instead of hanging on a stuck send', async () => {
    const test = harness({ drainMs: 10 });
    const neverSettles = test.tracker.begin();

    test.shutdown('SIGTERM');
    await vi.waitFor(() => expect(test.exitCode()).toBe(0), { timeout: 1_000 });
    expect(test.events).toContain('realtime');

    neverSettles();
  });

  it('force-exits when closing the sockets hangs', async () => {
    const test = harness({
      forceMs: 30,
      closeRealtime: () => new Promise<void>(() => undefined),
    });

    test.shutdown('SIGTERM');
    await vi.waitFor(() => expect(test.exitCode()).toBe(1), { timeout: 1_000 });
  });

  it('ignores a second signal', async () => {
    const test = harness();

    test.shutdown('SIGTERM');
    test.shutdown('SIGINT');
    await vi.waitFor(() => expect(test.exitCode()).toBe(0));

    expect(test.events.filter((event) => event === 'notify')).toHaveLength(1);
    expect(test.events.filter((event) => event.startsWith('exit:'))).toHaveLength(1);
  });
});

describe('in-flight tracker', () => {
  it('drains immediately when nothing is registered', async () => {
    await expect(createInFlightTracker().drainWithin(10)).resolves.toBe(true);
  });

  it('reports false at the deadline and true once the work settles', async () => {
    const tracker = createInFlightTracker();
    const done = tracker.begin();
    expect(tracker.size()).toBe(1);

    await expect(tracker.drainWithin(5)).resolves.toBe(false);
    done();
    expect(tracker.size()).toBe(0);
    await expect(tracker.drainWithin(5)).resolves.toBe(true);
  });
});
