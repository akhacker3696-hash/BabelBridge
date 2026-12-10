/**
 * Counts work that must finish before the process exits (NFR-11).
 *
 * Only the send path registers here: a `message:send` that has begun persisting is the
 * one operation whose loss a user notices. Translation, presence and typing are
 * deliberately excluded — they degrade, and waiting on a provider would make a deploy
 * take as long as the provider's timeout.
 */

export type InFlightTracker = {
  /** Registers one operation; the returned function settles it. Safe to call twice. */
  begin(): () => void;
  /** Operations currently registered. Used in the shutdown log line. */
  size(): number;
  /** Resolves `true` when the count reaches zero, `false` at the deadline. */
  drainWithin(ms: number): Promise<boolean>;
};

export function createInFlightTracker(): InFlightTracker {
  let active = 0;
  const waiters = new Set<() => void>();

  const settleIfIdle = (): void => {
    if (active !== 0) return;
    for (const waiter of waiters) waiter();
    waiters.clear();
  };

  return {
    begin() {
      active += 1;
      let done = false;
      return () => {
        if (done) return;
        done = true;
        active -= 1;
        settleIfIdle();
      };
    },

    size: () => active,

    drainWithin(ms) {
      if (active === 0) return Promise.resolve(true);

      return new Promise<boolean>((resolve) => {
        const onIdle = (): void => {
          clearTimeout(timer);
          waiters.delete(onIdle);
          resolve(true);
        };
        const timer = setTimeout(() => {
          waiters.delete(onIdle);
          resolve(false);
        }, ms);
        timer.unref?.();
        waiters.add(onIdle);
      });
    },
  };
}
