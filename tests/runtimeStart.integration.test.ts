import { describe, expect, it } from 'vitest';
import { memoizedStart, type Runtime } from '../src/runtime.js';

/**
 * Runtime startup regressions.
 *
 *  - R8: a transient boot failure must NOT pin a rejected promise forever — the next
 *    `getRuntime()` (via the shared `memoizedStart` memoizer) must retry `start()`.
 */

describe('memoizedStart (R8: transient boot failure is not pinned)', () => {
  it('clears the memo on rejection so the next call retries start()', async () => {
    const key = Symbol('test.runtime.r8');
    let calls = 0;
    const starter = async (): Promise<Runtime> => {
      calls += 1;
      if (calls === 1) throw new Error('Postgres briefly down');
      return { calls } as unknown as Runtime;
    };

    // First boot rejects (e.g. Postgres down in runMigrations).
    await expect(memoizedStart(key, starter)).rejects.toThrow('Postgres briefly down');

    // The rejected promise must have been cleared — the next call re-runs start() and succeeds,
    // instead of returning the pinned rejection forever.
    const rt = await memoizedStart(key, starter);
    expect(calls).toBe(2);
    expect(rt).toBeTruthy();

    // And once resolved it stays memoized (no third start()).
    await memoizedStart(key, starter);
    expect(calls).toBe(2);
  });
});
