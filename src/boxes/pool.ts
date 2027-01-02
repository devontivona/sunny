import { BoxesError } from './api.js';
import type { Vm, VmHost, VmSpec } from './vm.js';

/** Which sandboxes are awake: wakes them when needed, stops them when idle, and keeps the count
 *  under a cap for each kind. */

export type Kind = 'workshop' | 'app';

export interface KindLimits {
  awake: number;
  idleMs: number;
  /** How long to wait for a place before giving up. */
  waitMs: number;
  /** What to say then. */
  full: string;
}

interface Entry {
  kind: Kind;
  name: string;
  vm: Vm | null;
  /** Counts toward the cap: awake, starting or stopping. */
  placed: boolean;
  busy: number;
  lastUsed: number;
  /** Starts, stops and deletes of one sandbox happen one after another. */
  turn: Promise<unknown>;
}

/** With every place taken, one unused for this long gives up its own. */
const SPARE_MS = 60_000;

export class Pool {
  private readonly entries = new Map<string, Entry>();
  private readonly waiting = new Set<() => void>();

  constructor(
    private readonly host: VmHost,
    private readonly limits: Record<Kind, KindLimits>,
    private readonly onFull: (kind: Kind, name: string) => void = () => {},
  ) {}

  /** Take over those left running by an earlier process, so that they still get stopped. */
  async adopt(kindOf: (name: string) => Kind | null): Promise<void> {
    for (const name of await this.host.running()) {
      const kind = kindOf(name);
      if (kind) this.entry(kind, name).placed = true;
    }
  }

  /** Run `work` in a sandbox, waking or creating it first. It won't be stopped as idle meanwhile.
   *  `check` throws if it should no longer exist, and runs last before it would be created. */
  async use<T>(
    kind: Kind,
    spec: VmSpec,
    check: () => void,
    work: (vm: Vm) => Promise<T>,
  ): Promise<T> {
    const entry = this.entry(kind, spec.name);
    entry.busy++;
    entry.lastUsed = Date.now();
    try {
      return await work(await this.wake(entry, spec, check));
    } finally {
      entry.busy--;
      entry.lastUsed = Date.now();
      this.changed();
    }
  }

  /** The running sandbox if we believe it is awake, without checking. */
  peek(name: string): Vm | null {
    return this.entries.get(name)?.vm ?? null;
  }

  touch(name: string): void {
    const entry = this.entries.get(name);
    if (entry) entry.lastUsed = Date.now();
  }

  isAwake(name: string): boolean {
    return this.entries.get(name)?.placed ?? false;
  }

  async stop(name: string): Promise<void> {
    const entry = this.entries.get(name);
    if (entry) await this.inTurn(entry, () => this.stopNow(entry));
    else await this.host.stop(name);
  }

  /** Unless someone started using it, or has just done so. */
  async stopIfIdle(name: string, quietMs = 1_000): Promise<void> {
    const entry = this.entries.get(name);
    if (!entry) return;
    await new Promise((resolve) => setTimeout(resolve, quietMs));
    await this.inTurn(entry, async () => {
      if (entry.busy === 0 && Date.now() - entry.lastUsed >= quietMs) await this.stopNow(entry);
    });
  }

  async destroy(kind: Kind, name: string): Promise<void> {
    const entry = this.entry(kind, name);
    await this.inTurn(entry, async () => {
      await this.host.destroy(name);
      this.asleep(entry);
      if (entry.busy === 0) this.entries.delete(name);
    });
  }

  /** Stop what has gone unused. Called every so often. */
  async sweep(now = Date.now()): Promise<void> {
    await Promise.all(
      [...this.entries.values()]
        .filter((e) => e.placed && this.isIdle(e, now))
        .map((e) =>
          this.inTurn(e, async () => {
            if (e.placed && this.isIdle(e, now)) await this.stopNow(e);
          }),
        ),
    );
  }

  async stopAll(): Promise<void> {
    await Promise.allSettled([...this.entries.values()].map((e) => this.stop(e.name)));
  }

  private isIdle(e: Entry, now: number): boolean {
    return e.busy === 0 && now - e.lastUsed >= this.limits[e.kind].idleMs;
  }

  private entry(kind: Kind, name: string): Entry {
    let entry = this.entries.get(name);
    if (!entry) {
      entry = {
        kind,
        name,
        vm: null,
        placed: false,
        busy: 0,
        lastUsed: Date.now(),
        turn: Promise.resolve(),
      };
      this.entries.set(name, entry);
    }
    return entry;
  }

  private inTurn<T>(entry: Entry, work: () => Promise<T>): Promise<T> {
    const result = entry.turn.then(work);
    entry.turn = result.catch(() => {});
    return result;
  }

  private wake(entry: Entry, spec: VmSpec, check: () => void): Promise<Vm> {
    return this.inTurn(entry, async () => {
      if (entry.vm && (await entry.vm.alive())) return entry.vm;
      entry.vm = null;
      const problem = this.host.problem();
      if (problem) throw new BoxesError('unavailable', `Sandboxes are off: ${problem}.`);
      await this.takePlace(entry);
      try {
        check();
        entry.vm = await this.host.boot(spec);
        return entry.vm;
      } catch (err) {
        this.asleep(entry);
        throw err;
      }
    });
  }

  private async takePlace(entry: Entry): Promise<void> {
    if (entry.placed) return;
    const { awake, waitMs, full } = this.limits[entry.kind];
    const deadline = Date.now() + waitMs;
    for (;;) {
      const placed = [...this.entries.values()].filter((e) => e.kind === entry.kind && e.placed);
      if (placed.length < awake) {
        entry.placed = true;
        return;
      }
      const left = deadline - Date.now();
      if (left <= 0) {
        this.onFull(entry.kind, entry.name);
        throw new BoxesError('busy', full);
      }
      const now = Date.now();
      const spare = placed
        .filter((e) => e.busy === 0 && now - e.lastUsed >= SPARE_MS)
        .sort((a, b) => a.lastUsed - b.lastUsed)[0];
      if (spare) {
        await this.inTurn(spare, async () => {
          if (spare.busy === 0) await this.stopNow(spare);
        });
        continue;
      }
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          this.waiting.delete(done);
          resolve();
        };
        const timer = setTimeout(done, Math.min(left, 1_000));
        this.waiting.add(done);
      });
    }
  }

  private async stopNow(entry: Entry): Promise<void> {
    if (!entry.placed) return;
    entry.vm = null;
    await this.host.stop(entry.name);
    this.asleep(entry);
  }

  private asleep(entry: Entry): void {
    entry.vm = null;
    entry.placed = false;
    this.changed();
  }

  private changed(): void {
    for (const wake of [...this.waiting]) wake();
  }
}
