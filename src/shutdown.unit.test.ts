import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { exitAfterShutdownSignal } from './shutdown.js';

describe('exitAfterShutdownSignal', () => {
  const makeProc = () => Object.assign(new EventEmitter(), { exit: vi.fn() });
  const install = (flush = async () => {}) => {
    const proc = makeProc();
    exitAfterShutdownSignal({ flush, proc: proc as never });
    return proc;
  };
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it('exits shortly after the queue signals that it has stopped', async () => {
    const flush = vi.fn(async () => {});
    const proc = install(flush);
    proc.emit('SIGTERM');
    await vi.advanceTimersByTimeAsync(3_000);
    expect(proc.exit).not.toHaveBeenCalled(); // still cleaning up
    proc.emit('SIGTERM');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(flush).toHaveBeenCalledTimes(1);
    expect(proc.exit).toHaveBeenCalledExactlyOnceWith(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(proc.exit).toHaveBeenCalledTimes(1);
  });

  it('exits at the deadline when cleanup never finishes', async () => {
    const proc = install();
    proc.emit('SIGTERM');
    await vi.advanceTimersByTimeAsync(19_000);
    expect(proc.exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(proc.exit).toHaveBeenCalledTimes(1);
  });

  it('is not held up by a flush that hangs or fails', async () => {
    for (const flush of [() => new Promise<void>(() => {}), () => Promise.reject(new Error('x'))]) {
      const proc = install(flush);
      proc.emit('SIGINT');
      proc.emit('SIGINT');
      await vi.advanceTimersByTimeAsync(3_000);
      expect(proc.exit).toHaveBeenCalledTimes(1);
    }
  });
});
