import { mkdirSync } from 'node:fs';
import { lstat, readdir, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { logger } from '../logger.js';
import {
  BoxesError,
  type BoxesStatus,
  type Method,
  type Params,
  type PublishedApp,
  type Results,
} from './api.js';
import { Apps } from './apps.js';
import { Backups, type Saved } from './backup.js';
import { Pool, type Kind, type KindLimits } from './pool.js';
import type { Site } from './proxy.js';
import { Store, appBox, hashAccount, workshopBox, type AppRecord } from './state.js';
import type { Vm, VmHost, VmSpec } from './vm.js';
import * as tools from './workshop.js';

const log = logger('boxes');

const MINUTE = 60_000;
const DAY_MS = 24 * 60 * MINUTE;
/** Of this machine's disk, never given to sandboxes: Sunny and its database live here too. */
const KEEP_FREE_BYTES = 20 * 1024 ** 3;
const WORKSHOP_DISK_MB = 10 * 1024;
const APP_DISK_MB = 3 * 1024;
const BACKUP_HOUR = 4;

export interface BoxesOptions {
  /** Everything the service keeps. */
  dir: string;
  /** Where the sandboxes' disks are, one folder each, and the shared image. */
  vmDir: string;
  domain: string;
  firstPort?: number;
  startMs?: number;
  limits?: Partial<Record<Kind, Partial<KindLimits>>>;
}

/** Disk really taken by everything under `path`. */
async function diskUsed(path: string): Promise<number> {
  const info = await lstat(path).catch(() => null);
  if (!info) return 0;
  let bytes = info.blocks * 512;
  if (info.isDirectory()) {
    for (const name of await readdir(path).catch(() => []))
      bytes += await diskUsed(join(path, name));
  }
  return bytes;
}

/** The last time it was `BACKUP_HOUR` o'clock here. */
function lastNight(now: Date): Date {
  const at = new Date(now);
  at.setHours(BACKUP_HOUR, 0, 0, 0);
  if (at > now) at.setDate(at.getDate() - 1);
  return at;
}

export class Boxes {
  readonly store: Store;
  readonly pool: Pool;
  readonly apps: Apps;
  readonly backups: Backups;
  private backingUp: Promise<Results['backup']> | null = null;
  private sweeping = false;
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly host: VmHost,
    private readonly opts: BoxesOptions,
  ) {
    mkdirSync(opts.dir, { recursive: true, mode: 0o700 });
    this.store = new Store(join(opts.dir, 'state.json'));
    this.backups = new Backups(join(opts.dir, 'backups'));
    this.pool = new Pool(
      host,
      {
        workshop: {
          awake: 4,
          idleMs: 10 * MINUTE,
          waitMs: 30_000,
          full: 'Too many people are working at the moment. Try again in a few minutes.',
          ...opts.limits?.workshop,
        },
        app: {
          awake: 8,
          idleMs: 15 * MINUTE,
          waitMs: 15_000,
          full: 'Too many apps are awake at the moment. Try again in a minute.',
          ...opts.limits?.app,
        },
      },
      (kind, name) =>
        this.store.hitLimit(
          this.accountOf(name),
          kind === 'app' ? 'apps awake at once' : 'workshops awake at once',
        ),
    );
    this.apps = new Apps(
      this.store,
      this.pool,
      {
        domain: opts.domain,
        firstPort: opts.firstPort ?? 21_000,
        startMs: opts.startMs ?? 45_000,
      },
      (account, diskMb) => this.checkRoom(account, diskMb),
    );
  }

  /** Take over what is already running and finish what was interrupted. */
  async start(): Promise<void> {
    await this.pool.adopt((name) =>
      name.startsWith('w-') ? 'workshop' : name.startsWith('a-') ? 'app' : null,
    );
    for (const app of Object.values(this.store.data.apps))
      if (app.release === 0) app.removed = true;
    this.store.save();
    await this.tidy();
    this.timer = setInterval(() => void this.tidy(), 30_000);
  }

  /** Puts every sandbox to sleep, which also saves their disks. Apps wake on their next visit. */
  async close(): Promise<void> {
    clearInterval(this.timer);
    await this.pool.stopAll();
  }

  site(name: string): Site | null {
    const app = this.apps.live().find((a) => a.name === name);
    if (!app) return null;
    return {
      reach: () => this.apps.reach(app),
      touch: () => this.pool.touch(appBox(app)),
      doubt: () => this.apps.doubt(app),
      hitLimit: (what) => this.store.hitLimit(app.account, `${what} (${app.name})`),
    };
  }

  /** One request from Sunny. `signal` fires if Sunny stops waiting. */
  async handle<M extends Method>(
    method: M,
    params: Params<M>,
    signal?: AbortSignal,
  ): Promise<Results[M]> {
    const handlers: {
      [K in Method]: (p: Params<K>) => Promise<Results[K]>;
    } = {
      exec: (p) => this.inWorkshop(p.account, (vm) => tools.exec(vm, p, signal)),
      readFile: (p) => this.inWorkshop(p.account, (vm) => tools.readFile(vm, p.path, p)),
      writeFile: (p) => this.inWorkshop(p.account, (vm) => tools.writeFile(vm, p.path, p.content)),
      putFile: (p) =>
        this.inWorkshop(p.account, (vm) =>
          tools.putFile(vm, p.path, Buffer.from(p.base64, 'base64')),
        ),
      editFile: (p) =>
        this.inWorkshop(p.account, (vm) =>
          tools.editFile(vm, p.path, p.oldString, p.newString, p.replaceAll ?? false),
        ),
      readImage: (p) => this.inWorkshop(p.account, (vm) => tools.readImage(vm, p.path)),
      publish: (p) => {
        this.refuseErased(p.account);
        return this.apps.publish(p.account, p, (work) => this.inWorkshop(p.account, work));
      },
      takeDown: async (p) => {
        await this.apps.takeDown(this.apps.own(p.account, p.appId));
        return null;
      },
      listApps: async (p) => this.apps.live(p.account).map((a) => this.apps.describe(a)),
      status: () => this.status(),
      stop: async (p) => {
        await this.pool.stop(
          p.appId ? appBox(this.apps.own(p.account, p.appId)) : workshopBox(p.account),
        );
        return null;
      },
      destroyWorkshop: async (p) => {
        const workshop = this.store.data.workshops[p.account];
        if (!workshop) return null;
        workshop.removed = true;
        this.store.save();
        await this.finishWorkshop(p.account);
        return null;
      },
      destroyAccount: async (p) => {
        await this.destroyAccount(p.account);
        return null;
      },
      backup: () => this.backUp(),
      restore: (p) => this.restore(p.account, p.appId),
    };
    return handlers[method](params);
  }

  // --- workshops

  private workshopSpec(account: string): VmSpec {
    return { name: workshopBox(account), cpus: 2, memoryMb: 2 * 1024, diskMb: WORKSHOP_DISK_MB };
  }

  private async inWorkshop<T>(account: string, work: (vm: Vm) => Promise<T>): Promise<T> {
    this.refuseErased(account);
    const now = new Date().toISOString();
    const { workshops } = this.store.data;
    if (workshops[account]?.removed) await this.finishWorkshop(account);
    if (!workshops[account]) {
      await this.checkRoom(account, WORKSHOP_DISK_MB);
      workshops[account] ??= { createdAt: now, usedAt: now, removed: false };
    }
    workshops[account].usedAt = now;
    this.store.save();
    return this.useWorkshop(account, work);
  }

  private useWorkshop<T>(account: string, work: (vm: Vm) => Promise<T>): Promise<T> {
    const check = () => {
      this.refuseErased(account);
      const workshop = this.store.data.workshops[account];
      if (!workshop || workshop.removed) {
        throw new BoxesError('refused', 'The workshop was deleted meanwhile.');
      }
    };
    return this.pool.use('workshop', this.workshopSpec(account), check, work);
  }

  private async finishWorkshop(account: string): Promise<void> {
    await this.pool.destroy('workshop', workshopBox(account));
    delete this.store.data.workshops[account];
    this.store.save();
  }

  // --- accounts

  private refuseErased(account: string): void {
    if (this.store.isErased(account)) {
      throw new BoxesError('refused', 'This account was deleted.');
    }
  }

  private async destroyAccount(account: string): Promise<void> {
    const { erased, workshops, apps, held } = this.store.data;
    const theirs = Object.values(apps).filter((a) => a.account === account);
    // All of it is marked first: from here it is gone for everyone, and `tidy` finishes the rest if we
    // can't.
    if (!this.store.isErased(account)) erased.push(hashAccount(account));
    const workshop = workshops[account];
    if (workshop) workshop.removed = true;
    for (const app of theirs) {
      app.removed = true;
      this.store.hold(app.name, hashAccount(account), new Date(), 30);
    }
    for (const hold of Object.values(held)) {
      if (hold.account === account) hold.account = hashAccount(account);
    }
    this.store.data.limits = this.store.data.limits.filter((l) => l.account !== account);
    this.store.save();
    await this.backups.erase(workshopBox(account));
    for (const app of theirs) await this.backups.erase(appBox(app));
    if (workshop) await this.finishWorkshop(account);
    for (const app of theirs) await this.apps.inTurn(app.id, () => this.apps.finishRemoval(app));
  }

  private accountOf(box: string): string | null {
    return (
      Object.values(this.store.data.apps).find((a) => appBox(a) === box)?.account ??
      Object.keys(this.store.data.workshops).find((a) => workshopBox(a) === box) ??
      null
    );
  }

  // --- upkeep

  /** Every half minute: stop what is idle, finish deletions, back up at night. Never throws. */
  async tidy(): Promise<void> {
    if (this.sweeping) return;
    this.sweeping = true;
    const attempt = async (what: string, work: () => Promise<unknown>) => {
      try {
        await work();
      } catch (err) {
        log.warn(`could not ${what}; will try again`, { error: String(err) });
      }
    };
    try {
      await attempt('stop idle sandboxes', () => this.pool.sweep());
      for (const [account, w] of Object.entries(this.store.data.workshops)) {
        if (w.removed) await attempt('delete a workshop', () => this.finishWorkshop(account));
      }
      for (const app of Object.values(this.store.data.apps)) {
        if (app.removed) {
          await attempt('delete an app', () =>
            this.apps.inTurn(app.id, () => this.apps.finishRemoval(app)),
          );
        }
      }
      const now = new Date();
      for (const [name, hold] of Object.entries(this.store.data.held)) {
        if (hold.until <= now.toISOString()) delete this.store.data.held[name];
      }
      if ((this.store.data.lastBackupAt ?? '') < lastNight(now).toISOString()) {
        void attempt('back up', () => this.backUp());
      }
    } finally {
      this.sweeping = false;
    }
  }

  /** Refuse a new sandbox unless every one could fill its disk and this machine still have room. */
  private async checkRoom(account: string, diskMb: number): Promise<void> {
    const fs = await statfs(this.opts.dir);
    let promised = 0;
    const count = async (box: string, mb: number) => {
      promised += Math.max(0, mb * 1024 ** 2 - (await this.boxDisk(box)));
    };
    for (const other of Object.keys(this.store.data.workshops)) {
      await count(workshopBox(other), WORKSHOP_DISK_MB);
    }
    // An app being published is already on the list.
    const ready = Object.values(this.store.data.apps).filter((a) => a.release > 0);
    for (const app of ready) await count(appBox(app), APP_DISK_MB);
    if (fs.bavail * fs.bsize - promised - diskMb * 1024 ** 2 >= KEEP_FREE_BYTES) return;
    this.store.hitLimit(account, 'disk space on this machine');
    throw new BoxesError('unavailable', 'This machine is out of room for now.');
  }

  private boxDisk(box: string): Promise<number> {
    return diskUsed(join(this.opts.vmDir, 'sandboxes', box));
  }

  private async status(): Promise<BoxesStatus> {
    const { workshops, limits, lastBackupAt } = this.store.data;
    const since = new Date(Date.now() - DAY_MS).toISOString();
    const counted = new Map<string, BoxesStatus['limits'][number]>();
    for (const { at, account, what } of limits) {
      if (at <= since) continue;
      const key = JSON.stringify([account, what]);
      const line = counted.get(key) ?? { account, what, times: 0 };
      line.times++;
      counted.set(key, line);
    }
    return {
      problem: this.host.problem(),
      workshops: await Promise.all(
        Object.entries(workshops)
          .filter(([, w]) => !w.removed)
          .map(async ([account, w]) => ({
            account,
            awake: this.pool.isAwake(workshopBox(account)),
            diskBytes: await this.boxDisk(workshopBox(account)),
            lastUsedAt: w.usedAt,
          })),
      ),
      apps: await Promise.all(
        this.apps.live().map(async (app): Promise<BoxesStatus['apps'][number]> => {
          const shown: PublishedApp = this.apps.describe(app);
          return { ...shown, diskBytes: await this.boxDisk(appBox(app)), lastUsedAt: app.usedAt };
        }),
      ),
      diskBytes:
        (await diskUsed(this.opts.vmDir)) + (await diskUsed(join(this.opts.dir, 'backups'))),
      lastBackupAt,
      limits: [...counted.values()],
    };
  }

  private backUp(): Promise<Results['backup']> {
    this.backingUp ??= this.backUpAll().finally(() => (this.backingUp = null));
    return this.backingUp;
  }

  /** One at a time, skipping what nobody has used since its last copy. */
  private async backUpAll(): Promise<Results['backup']> {
    const began = new Date();
    const last = this.store.data.lastBackupAt ?? '';
    const isDue = async (box: string, usedAt: string | null) =>
      this.pool.isAwake(box) ||
      (usedAt ?? '') >= last ||
      (await this.backups.list(box)).length === 0;
    const failed: string[] = [];
    let saved = 0;
    const save = async (
      box: string,
      what: string,
      account: string,
      use: (work: (vm: Vm) => Promise<void>) => Promise<void>,
      kind: Saved,
    ) => {
      const wasAwake = this.pool.isAwake(box);
      try {
        await use((vm) => this.backups.save(box, kind, vm));
        saved++;
      } catch (err) {
        failed.push(what);
        this.store.hitLimit(account, `backup failed (${what})`);
        log.warn('a backup failed', { what, error: String(err) });
      }
      if (!wasAwake) await this.pool.stopIfIdle(box).catch(() => {});
    };
    for (const [account, w] of Object.entries(this.store.data.workshops)) {
      if (!w.removed && (await isDue(workshopBox(account), w.usedAt))) {
        await save(
          workshopBox(account),
          'workshop',
          account,
          (w) => this.useWorkshop(account, w),
          'home',
        );
      }
    }
    for (const app of this.apps.live()) {
      if (await isDue(appBox(app), app.usedAt)) {
        await this.apps.inTurn(app.id, async () => {
          if (!app.removed)
            await save(appBox(app), app.name, app.account, (w) => this.apps.use(app, w), 'data');
        });
      }
    }
    const boxes = new Set([
      ...Object.keys(this.store.data.workshops).map(workshopBox),
      ...Object.values(this.store.data.apps).map(appBox),
    ]);
    await this.backups.eraseOld((box) => boxes.has(box), 30 * DAY_MS);
    this.store.data.lastBackupAt = began.toISOString();
    this.store.save();
    log.info('backed up', { saved, failed: failed.length });
    return { saved, failed };
  }

  private async restore(account: string, appId?: string): Promise<Results['restore']> {
    const put = async (box: string, kind: Saved, vm: Vm) => {
      const from = await this.backups.restore(box, kind, vm);
      if (!from) throw new BoxesError('refused', 'There is no backup of that.');
      return { from };
    };
    if (!appId) return this.inWorkshop(account, (vm) => put(workshopBox(account), 'home', vm));
    const app: AppRecord = this.apps.own(account, appId);
    return this.apps.inTurn(app.id, async () => {
      // Asleep first, so that its server isn't writing to the files we replace.
      await this.pool.stop(appBox(app));
      const done = await this.apps.use(app, (vm) => put(appBox(app), 'data', vm));
      await this.pool.stop(appBox(app));
      return done;
    });
  }
}
