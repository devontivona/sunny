import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import { PassThrough } from 'node:stream';
import { logger } from '../logger.js';
import { BoxesError, type PublishedApp } from './api.js';
import {
  GUEST_PORTS,
  RUNNER,
  RUNNER_SOURCE,
  STATIC_SERVER,
  STATIC_SERVER_SOURCE,
  appEnv,
  appMark,
  killMarkedScript,
  logFile,
  releaseDir,
} from './guest.js';
import { checkName } from './names.js';
import type { Pool } from './pool.js';
import { appBox, newAppId, type AppRecord, type Store } from './state.js';
import type { Vm, VmSpec } from './vm.js';
import { HOME, insidePath } from './workshop.js';

const log = logger('boxes:apps');

export const MAX_APPS = 10;
const HOLD_DAYS = 30;
const MAX_PUBLISH_BYTES = 1024 * 1024 * 1024;
const COPY_MS = 5 * 60_000;
/** How long the version being replaced has to finish what it is doing. */
const DRAIN_MS = 3_000;
/** After an app failed to start, visitors are told at once for this long instead of each waiting. */
const FAILED_MS = 10_000;

export interface AppsOptions {
  domain: string;
  /** Below the range Linux picks outgoing ports from, so that nothing takes one while an app sleeps. */
  firstPort: number;
  /** How long a server has to answer. */
  startMs: number;
}

/** The text after which a file path inside a shell script is safe. */
const sh = (script: string, ...args: string[]) => ['/bin/bash', '-c', script, 'bash', ...args];

export class Apps {
  /** Which release we have seen answer, in which run of the sandbox. */
  private readonly serving = new WeakMap<Vm, number>();
  private readonly starting = new Map<string, Promise<void>>();
  private readonly failedAt = new Map<string, number>();
  private readonly turns = new Map<string, Promise<unknown>>();

  constructor(
    private readonly store: Store,
    private readonly pool: Pool,
    private readonly opts: AppsOptions,
    /** Refuses when this machine is short of disk. */
    private readonly checkRoom: (account: string, diskMb: number) => Promise<void>,
  ) {}

  spec(app: AppRecord): VmSpec {
    return {
      name: appBox(app),
      cpus: 1,
      memoryMb: 512,
      diskMb: 3 * 1024,
      ports: app.ports.map((host, i) => ({ host, guest: GUEST_PORTS[i as 0 | 1] })),
    };
  }

  /** In the app's sandbox, awake, whether or not its server is running. */
  use<T>(app: AppRecord, work: (vm: Vm) => Promise<T>): Promise<T> {
    const check = () => {
      if (app.removed) throw new BoxesError('refused', 'The app was taken down.');
    };
    return this.pool.use('app', this.spec(app), check, work);
  }

  host(app: { name: string }): string {
    return `${app.name}.${this.opts.domain}`;
  }

  describe(app: AppRecord): PublishedApp {
    const { id, account, name, start, createdAt, publishedAt } = app;
    return {
      id,
      account,
      name,
      url: `https://${this.host(app)}`,
      start,
      awake: this.pool.isAwake(appBox(app)),
      createdAt,
      publishedAt,
    };
  }

  /** Live ones only. */
  live(account?: string): AppRecord[] {
    return this.store.apps(account).filter((a) => a.release > 0);
  }

  own(account: string, id: string): AppRecord {
    const app = this.live(account).find((a) => a.id === id);
    if (!app) throw new BoxesError('refused', 'There is no such app, or it was taken down.');
    return app;
  }

  /** Publishes and removals of one app happen one after another. */
  inTurn<T>(id: string, work: () => Promise<T>): Promise<T> {
    const result = (this.turns.get(id) ?? Promise.resolve()).then(work);
    const settled = result.catch(() => {});
    this.turns.set(id, settled);
    void settled.then(() => this.turns.get(id) === settled && this.turns.delete(id));
    return result;
  }

  async publish(
    account: string,
    input: { name: string; dir: string; start?: string; appId?: string },
    workshop: <T>(work: (vm: Vm) => Promise<T>) => Promise<T>,
  ): Promise<{ app: PublishedApp; created: boolean }> {
    const name = input.name.trim().toLowerCase();
    const same = this.store.appNamed(name);
    const existing = input.appId
      ? this.own(account, input.appId)
      : same?.account === account && same.release > 0
        ? same
        : undefined;
    if (name !== existing?.name) {
      const now = new Date().toISOString();
      checkName(name, (n) => {
        const held = this.store.data.held[n];
        return !!this.store.appNamed(n) || (!!held && held.until > now && held.account !== account);
      });
    }
    const start = input.start?.trim() || null;
    if (existing) {
      return this.inTurn(existing.id, async () => {
        const app = this.own(account, existing.id); // it may have been taken down while we waited
        await workshop((from) => this.release(app, { name, start, dir: input.dir }, from));
        return { app: this.describe(app), created: false };
      });
    }

    if (this.store.apps(account).length >= MAX_APPS) {
      this.store.hitLimit(account, `${MAX_APPS} apps`);
      throw new BoxesError(
        'refused',
        `That would be more than ${MAX_APPS} apps. Take one down first, or publish over one.`,
      );
    }
    const now = new Date().toISOString();
    const app: AppRecord = {
      id: newAppId(),
      account,
      name,
      ports: this.freePorts(),
      release: 0,
      start,
      createdAt: now,
      publishedAt: now,
      usedAt: null,
      removed: false,
    };
    // Saved first: the name is theirs from here, and if we die halfway the next start cleans up.
    this.store.data.apps[app.id] = app;
    this.store.save();
    return this.inTurn(app.id, async () => {
      try {
        await this.checkRoom(account, this.spec(app).diskMb);
        await workshop((from) => this.release(app, { name, start, dir: input.dir }, from));
        return { app: this.describe(app), created: true };
      } catch (err) {
        app.removed = true;
        this.store.save();
        await this.finishRemoval(app).catch((e: unknown) =>
          log.warn('could not delete a failed app yet', { app: app.id, error: String(e) }),
        );
        throw err;
      }
    });
  }

  async takeDown(app: AppRecord): Promise<void> {
    app.removed = true; // visitors get a 404 from here on
    this.store.hold(app.name, app.account, new Date(), HOLD_DAYS);
    this.store.save();
    await this.inTurn(app.id, () => this.finishRemoval(app));
  }

  async finishRemoval(app: AppRecord): Promise<void> {
    await this.pool.destroy('app', appBox(app));
    delete this.store.data.apps[app.id];
    this.store.save();
  }

  /** Make sure the live version is answering, and say where. Visitors who arrive together share one
   *  start. */
  async reach(app: AppRecord): Promise<number> {
    const box = appBox(app);
    this.pool.touch(box);
    const vm = this.pool.peek(box);
    if (!vm || this.serving.get(vm) !== app.release) {
      const failed = this.failedAt.get(app.id) ?? 0;
      if (Date.now() - failed < FAILED_MS) throw new BoxesError('unavailable', 'It did not start.');
      let start = this.starting.get(app.id);
      if (!start) {
        start = this.wake(app).finally(() => this.starting.delete(app.id));
        this.starting.set(app.id, start);
      }
      await start;
    }
    return app.ports[app.release % 2]!;
  }

  /** Something went wrong talking to it: check before trusting it again. */
  doubt(app: AppRecord): void {
    const vm = this.pool.peek(appBox(app));
    if (vm) this.serving.delete(vm);
  }

  private async wake(app: AppRecord): Promise<void> {
    app.usedAt = new Date().toISOString();
    this.store.save();
    await this.use(app, async (vm) => {
      const { release } = app;
      // Left running by an earlier run of this service, perhaps.
      if (!(await this.answers(app, release))) {
        await this.kill(vm, release);
        await this.launch(vm, release, app.start);
        const problem = await this.awaitAnswer(vm, app, release);
        if (problem) {
          this.failedAt.set(app.id, Date.now());
          log.warn('an app did not start', { app: app.id, name: app.name });
          throw new BoxesError('unavailable', problem);
        }
      }
      this.serving.set(vm, release);
      this.failedAt.delete(app.id);
    });
  }

  private async release(
    app: AppRecord,
    next: { name: string; start: string | null; dir: string },
    workshop: Vm,
  ): Promise<void> {
    const dir = await this.measure(workshop, app.account, next);
    await this.use(app, async (vm) => {
      const release = app.release + 1;
      const old = app.release;
      const into = releaseDir(release);
      const clean = async () => {
        await this.kill(vm, release);
        await vm.run(['rm', '-rf', into], { timeoutMs: 60_000 });
      };
      await clean(); // whatever an earlier try left
      await vm.run(['mkdir', '-p', into, '/data', '/opt/sunny'], { timeoutMs: 10_000 });
      await vm.writeFile(STATIC_SERVER, STATIC_SERVER_SOURCE);
      await vm.writeFile(RUNNER, RUNNER_SOURCE);
      try {
        await copyFolder(workshop, dir, vm, into);
        await this.launch(vm, release, next.start);
        const problem = await this.awaitAnswer(vm, app, release, next.name);
        if (problem) {
          const kept = old > 0 ? ' The version that was live still is.' : '';
          throw new BoxesError('refused', `Not published: ${problem}${kept}`);
        }
      } catch (err) {
        await clean().catch(() => {});
        throw err;
      }

      if (app.removed) throw new BoxesError('refused', 'The app was taken down meanwhile.');
      const now = new Date();
      if (next.name !== app.name) {
        this.store.hold(app.name, app.account, now, HOLD_DAYS);
      }
      delete this.store.data.held[next.name];
      app.release = release;
      app.name = next.name;
      app.start = next.start;
      app.publishedAt = app.usedAt = now.toISOString();
      this.store.save();
      this.serving.set(vm, release);
      this.failedAt.delete(app.id);
      if (old > 0) {
        // Out of everyone's way: the new version is already live.
        await new Promise((resolve) => setTimeout(resolve, DRAIN_MS));
        await this.kill(vm, old);
        await vm.run(['rm', '-rf', releaseDir(old), logFile(old)], { timeoutMs: 60_000 });
      }
    });
  }

  /** Check the folder before touching the app; answers with its real path. */
  private async measure(
    vm: Vm,
    account: string,
    { dir, start }: { dir: string; start: string | null },
  ): Promise<string> {
    let out = '';
    const { code } = await vm.run(
      sh(
        'cd -- "$1" 2>/dev/null || exit 2; pwd -P; du -sb --exclude=.git . | cut -f1; [ -f index.html ] && echo index',
        insidePath(dir),
      ),
      { timeoutMs: 60_000, onOutput: (chunk, from) => void (from === 'stdout' && (out += chunk)) },
    );
    if (code === 2) throw new BoxesError('refused', `There is no folder at "${dir}".`);
    const [real = '', size, index] = out.trim().split('\n');
    if (!real.startsWith('/') || !Number.isFinite(Number(size))) {
      throw new BoxesError('refused', `Could not read the folder at "${dir}".`);
    }
    if (real === '/' || real === HOME) {
      throw new BoxesError('refused', 'Put what you want to publish in a folder of its own first.');
    }
    if (!start && index !== 'index') {
      throw new BoxesError(
        'refused',
        `"${dir}" has no index.html. Publish the folder that has it (often dist/ or build/), or give a start command if this is a server.`,
      );
    }
    if (Number(size) > MAX_PUBLISH_BYTES) {
      this.store.hitLimit(account, 'the 1 GB size of an app');
      throw new BoxesError('refused', `"${dir}" is over the 1 GB limit for an app.`);
    }
    return real;
  }

  private async launch(vm: Vm, release: number, start: string | null): Promise<void> {
    await vm.run(
      sh(
        `setsid bash ${RUNNER} "$1" "$2" > /dev/null 2>&1 < /dev/null &`,
        releaseDir(release),
        logFile(release),
      ),
      { env: appEnv(release, start), timeoutMs: 10_000 },
    );
  }

  private async kill(vm: Vm, release: number): Promise<void> {
    await vm.run(['/bin/sh', '-c', killMarkedScript(appMark(release))], { timeoutMs: 15_000 });
  }

  /** Null once it answers, otherwise what went wrong, with the end of its log. */
  private async awaitAnswer(
    vm: Vm,
    app: AppRecord,
    release: number,
    name = app.name,
  ): Promise<string | null> {
    const deadline = Date.now() + this.opts.startMs;
    let tail = '';
    let stopped = 0;
    let status: number | null = null;
    while (Date.now() < deadline && stopped < 3) {
      status = await this.probe(app.ports[release % 2]!, name);
      if (status !== null && status < 500) return null;
      await new Promise((resolve) => setTimeout(resolve, 300));
      tail = '';
      await vm.run(['tail', '-c', '3000', logFile(release)], {
        timeoutMs: 5_000,
        onOutput: (chunk, from) => void (from === 'stdout' && (tail += chunk)),
      });
      stopped = tail.split('[stopped with exit code').length - 1;
    }
    const why =
      status !== null
        ? `it answered ${status} at /.`
        : stopped >= 3
          ? 'the start command keeps exiting.'
          : 'nothing answered. The server must listen on 0.0.0.0, on the port in $PORT.';
    return `${why}${tail.trim() ? ` Its log ends:\n${tail.trim()}\n` : ''}`;
  }

  private async answers(app: AppRecord, release: number): Promise<boolean> {
    const status = await this.probe(app.ports[release % 2]!, app.name);
    return status !== null && status < 500;
  }

  private probe(port: number, name: string): Promise<number | null> {
    return new Promise((resolve) => {
      const req = request(
        {
          host: '127.0.0.1',
          port,
          path: '/',
          agent: false,
          headers: { host: this.host({ name }) },
        },
        (res) => {
          resolve(res.statusCode ?? null);
          res.destroy();
        },
      );
      req.setTimeout(5_000, () => req.destroy());
      req.on('error', () => resolve(null));
      req.on('close', () => resolve(null));
      req.end();
    });
  }

  private freePorts(): [number, number] {
    const used = listeningPorts();
    for (const app of Object.values(this.store.data.apps)) app.ports.forEach((p) => used.add(p));
    for (let port = this.opts.firstPort; port < this.opts.firstPort + 4_000; port += 2) {
      if (!used.has(port) && !used.has(port + 1)) return [port, port + 1];
    }
    throw new BoxesError('unavailable', 'There is no room for another app.');
  }
}

/** What anything on this machine is listening on. */
function listeningPorts(): Set<number> {
  const ports = new Set<number>();
  for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
    try {
      for (const line of readFileSync(file, 'utf8').split('\n').slice(1)) {
        const [, local, , state] = line.trim().split(/\s+/);
        if (state === '0A') ports.add(parseInt(local?.split(':')[1] ?? '', 16));
      }
    } catch {
      // not Linux, or no IPv6
    }
  }
  return ports;
}

/** Streams a folder from one sandbox into another. It passes through our memory as one tar and is
 *  never unpacked on this machine, so no path or link in it can mean anything here. */
export async function copyFolder(from: Vm, dir: string, to: Vm, into: string): Promise<void> {
  const pipe = new PassThrough({ highWaterMark: 4 * 1024 * 1024 });
  const stop = new AbortController();
  const fail = (err: Error) => {
    stop.abort(err);
    pipe.destroy();
  };
  pipe.on('error', () => {});
  let bytes = 0;
  const errors = { pack: '', unpack: '' };

  const pack = from
    .run(['tar', '-C', dir, '--exclude=./.git', '-cf', '-', '.'], {
      timeoutMs: COPY_MS,
      signal: stop.signal,
      onOutput: async (chunk, source) => {
        if (source === 'stderr') {
          errors.pack = (errors.pack + chunk).slice(-500);
          return;
        }
        bytes += chunk.length;
        // `du` measured it, but that was a different moment and the sandbox's own word.
        if (bytes > MAX_PUBLISH_BYTES * 1.2) fail(new Error('the folder is too big'));
        else if (!pipe.destroyed && !pipe.write(chunk)) {
          await once(pipe, 'drain', { signal: stop.signal }).catch(() => {});
        }
      },
    })
    .then((result) => {
      // 1 = a file changed while being read, which is normal in a folder being worked on.
      if (result.code !== 0 && result.code !== 1) {
        fail(new Error(errors.pack || 'reading the folder failed'));
      }
      pipe.end();
    }, fail);
  const unpack = to
    .run(['tar', '-C', into, '--no-same-owner', '-xf', '-'], {
      timeoutMs: COPY_MS,
      stdin: pipe,
      signal: stop.signal,
      onOutput: (chunk) => void (errors.unpack = (errors.unpack + chunk).slice(-500)),
    })
    .then((result) => {
      if (result.code !== 0) fail(new Error(errors.unpack || 'writing the copy failed'));
    }, fail);
  await Promise.all([pack, unpack]);
  if (stop.signal.aborted) {
    throw new BoxesError(
      'refused',
      `Could not copy the folder: ${(stop.signal.reason as Error).message}.`,
    );
  }
}
