import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeVmHost } from '../../tests/fakes/vmHost.js';
import { Pool } from './pool.js';

const MINUTE = 60_000;
const spec = (name: string) => ({ name, cpus: 1, memoryMb: 1, diskMb: 1 });
const ok = () => {};

describe('Pool', () => {
  let host: FakeVmHost;
  let pool: Pool;
  let full: string[];
  const use = (name: string, work: () => Promise<unknown> = async () => {}) =>
    pool.use('app', spec(name), ok, work);

  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeVmHost();
    full = [];
    const limits = { awake: 2, idleMs: 15 * MINUTE, waitMs: 10_000, full: 'All full.' };
    pool = new Pool(host, { app: limits, workshop: limits }, (_, name) => full.push(name));
  });
  afterEach(() => void vi.useRealTimers());

  it('starts one once for everyone who wants it', async () => {
    await Promise.all([use('a'), use('a'), use('a')]);
    expect(host.log).toEqual(['boot a']);
  });

  it('stops what is idle, never what is busy', async () => {
    let finish!: () => void;
    const long = use('busy', () => new Promise<void>((resolve) => (finish = resolve)));
    await use('idle');
    vi.advanceTimersByTime(16 * MINUTE);
    await pool.sweep();
    expect(host.log.slice(2)).toEqual(['stop idle']);
    finish();
    await long;
    await pool.sweep();
    expect(pool.isAwake('busy')).toBe(true); // it was in use until just now
  });

  it('starts one again that died', async () => {
    await use('a');
    host.awake.delete('a');
    await use('a');
    expect(host.log).toEqual(['boot a', 'boot a']);
  });

  it('waits for a place, then gives up with the message', async () => {
    const hold = () => new Promise<void>(() => {});
    void use('a', hold);
    void use('b', hold);
    const third = use('c').catch((err: Error) => err.message);
    await vi.advanceTimersByTimeAsync(11_000);
    expect(await third).toBe('All full.');
    expect(full).toEqual(['c']);
    expect(pool.isAwake('c')).toBe(false);
    await pool.use('workshop', spec('w'), ok, async () => {}); // the other kind has its own places
  });

  it('takes the place of the one unused longest', async () => {
    await use('a');
    vi.advanceTimersByTime(2 * MINUTE);
    await use('b');
    vi.advanceTimersByTime(2 * MINUTE);
    await use('c');
    expect(host.log).toEqual(['boot a', 'boot b', 'stop a', 'boot c']);
  });

  it('gives the place back when starting fails', async () => {
    host.onBoot = () => Promise.reject(new Error('no'));
    await expect(use('a')).rejects.toThrow('no');
    await expect(use('b')).rejects.toThrow('no');
    host.onBoot = () => {};
    await use('c');
    await use('d');
  });

  it('never creates one that was deleted while someone waited for it', async () => {
    let deleted = false;
    await use('a');
    const gone = pool.destroy('app', 'a').then(() => (deleted = true));
    const late = pool.use(
      'app',
      spec('a'),
      () => {
        if (deleted) throw new Error('deleted');
      },
      async () => {},
    );
    await gone;
    await expect(late).rejects.toThrow('deleted');
    expect(host.disks.has('a')).toBe(false);
  });

  it('takes over those already running', async () => {
    host.awake.add('a').add('other');
    await pool.adopt((name) => (name === 'a' ? 'app' : null));
    expect(pool.isAwake('a')).toBe(true);
    vi.advanceTimersByTime(16 * MINUTE);
    await pool.sweep();
    expect([...host.awake]).toEqual(['other']);
  });

  it('says why when this machine cannot', async () => {
    host.broken = 'no access';
    await expect(use('a')).rejects.toThrow('Sandboxes are off: no access.');
  });
});
