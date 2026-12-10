/**
 * Every external call gets a deadline (G7). Readiness probes use this too, so a
 * hung dependency reports `down` instead of hanging the load balancer's request.
 *
 * The timeout rejects; it must never throw from inside a timer callback, which
 * would surface as an uncaught exception and take the process down.
 */

export class TimeoutError extends Error {
  readonly ms: number;

  constructor(ms: number) {
    super(`timed out after ${ms}ms`);
    this.name = 'TimeoutError';
    this.ms = ms;
  }
}

export async function withTimeout<T>(operation: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new TimeoutError(ms)), ms);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
