import { describe, expect, it } from 'vitest';
import { TimeoutError, withTimeout } from '../src/util/timeout.js';

describe('withTimeout', () => {
  it('resolves when the operation wins the race', async () => {
    await expect(withTimeout(Promise.resolve('ok'), 50)).resolves.toBe('ok');
  });

  it('rejects with a TimeoutError instead of hanging', async () => {
    // Regression: throwing from inside the timer callback crashed the process as an
    // uncaught exception rather than rejecting this promise.
    await expect(withTimeout(new Promise<never>(() => {}), 20)).rejects.toBeInstanceOf(TimeoutError);
  });

  it('propagates the original rejection unchanged', async () => {
    await expect(withTimeout(Promise.reject(new Error('boom')), 50)).rejects.toThrow('boom');
  });

  it('names the deadline in the error', async () => {
    await expect(withTimeout(new Promise<never>(() => {}), 15)).rejects.toThrow('15ms');
  });
});
