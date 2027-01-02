import { randomBytes } from 'node:crypto';
import { accessSync, constants } from 'node:fs';
import { NetworkPolicy, Sandbox, SandboxNotFoundError } from 'microsandbox';
import { BoxesError } from './api.js';
import { MARK, killMarkedScript, runMark } from './guest.js';

/**
 * The one file that knows which sandbox we use (microsandbox, pinned to exactly 0.8.7). Everything
 * else speaks to the small interface below, so that it can be swapped, and faked in tests.
 */

export interface VmSpec {
  name: string;
  cpus: number;
  memoryMb: number;
  /** The most it may ever take. Files deleted inside never give space back to this machine. */
  diskMb: number;
  /** Ports on this machine's loopback that lead to ports inside. Fixed when it is created. */
  ports?: readonly { host: number; guest: number }[];
}

export interface RunOptions {
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs: number;
  stdin?: AsyncIterable<Uint8Array>;
  /** Awaited, so a slow reader slows the command instead of filling memory. */
  onOutput?: (chunk: Buffer, from: 'stdout' | 'stderr') => void | Promise<void>;
  signal?: AbortSignal;
}

export interface RunResult {
  /** Null when it was cut short. */
  code: number | null;
  timedOut: boolean;
}

/** One sandbox that is running. Every path is resolved inside it, symlinks included. */
export interface Vm {
  alive(): Promise<boolean>;
  /** Cut short by the timeout or the signal, it takes everything it started with it. */
  run(argv: readonly string[], opts: RunOptions): Promise<RunResult>;
  stat(path: string): Promise<{ kind: 'file' | 'directory' | 'other'; size: number } | null>;
  /** Throws past `maxBytes`, whatever size the sandbox claims the file is. */
  readFile(path: string, maxBytes: number): Promise<Buffer>;
  writeFile(path: string, data: string | Buffer): Promise<void>;
}

export interface VmHost {
  /** Why sandboxes can't run here at all, or null. */
  problem(): string | null;
  /** The names of every one that is running, including from before this process started. */
  running(): Promise<string[]>;
  /** Create it if it doesn't exist, start it if it isn't running. */
  boot(spec: VmSpec): Promise<Vm>;
  /** Saves everything to disk first. */
  stop(name: string): Promise<void>;
  /** Delete it and its disk. Fine if it never existed. */
  destroy(name: string): Promise<void>;
}

/** Node 24, Python 3, git, a C compiler and ImageMagick. Pinned, so that what someone builds in their
 *  workshop runs the same in their app. Changing it affects only sandboxes created afterwards. */
const IMAGE =
  'docker.io/library/node@sha256:94e2ee3f505eff24c7ce2b866a6df9285f9652c42c9beefd1070ec3effc13e1f';

/** Mail, which a friend's sandbox has no business sending from our address. */
const MAIL_PORTS = [25, 465, 587, 2525];

/** microsandbox's own default (the internet, and nothing on this machine or our networks), less
 *  mail. First match wins. Never add an allow rule here. */
function networkPolicy(): NetworkPolicy {
  const standard = NetworkPolicy.fromProfiles(['public']);
  return {
    ...standard,
    rules: [
      {
        direction: 'egress',
        destination: { kind: 'any' },
        protocols: ['tcp'],
        ports: MAIL_PORTS.map((port) => ({ start: port, end: port })),
        action: 'deny',
      },
      ...standard.rules,
    ],
  };
}

const STOP_MS = 20_000;
const FILE_MS = 30_000;
/** How long a killed command may take to let go of its output. */
const LET_GO_MS = 1_500;
async function within<T>(ms: number, what: string, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} took too long`)), ms);
  });
  work.catch(() => {}); // it may still fail after we stopped waiting
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** What went wrong with a file, in the sandbox's own words (out of space, read-only, ...). */
function fileError(err: unknown): Error {
  const text = err instanceof Error ? err.message : String(err);
  return new BoxesError('refused', text.replace(/^.*sandbox fs error: /, ''));
}

class MicrosandboxVm implements Vm {
  constructor(private readonly sandbox: Sandbox) {}

  async alive(): Promise<boolean> {
    return (await this.sandbox.status().catch(() => null)) === 'running';
  }

  async run(argv: readonly string[], opts: RunOptions): Promise<RunResult> {
    const [command, ...args] = argv;
    if (!command) throw new Error('nothing to run');
    opts.signal?.throwIfAborted();
    const mark = opts.env?.[MARK] ?? randomBytes(8).toString('hex');
    const handle = await this.sandbox.execStreamWith(command, (b) => {
      b.args([...args]).envs({ ...opts.env, ...runMark(mark) });
      if (opts.cwd) b.cwd(opts.cwd);
      // Ours fires first; this one is for when this process is gone by then.
      b.timeoutMilliseconds(opts.timeoutMs + 10_000);
      return opts.stdin ? b.stdinPipe() : b.stdinNull();
    });

    let timedOut = false;
    let cut = false;
    let letGo!: () => void;
    const gone = new Promise<null>((resolve) => (letGo = () => resolve(null)));
    let killing: Promise<unknown> | undefined;
    const kill = () => {
      cut = true;
      killing ??= Promise.all([
        handle.kill().catch(() => {}),
        within(
          10_000,
          'stopping it',
          this.sandbox.exec('sh', ['-c', killMarkedScript(mark)]),
        ).catch(() => {}),
      ]);
      setTimeout(letGo, LET_GO_MS);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, opts.timeoutMs);
    opts.signal?.addEventListener('abort', kill, { once: true });
    if (opts.signal?.aborted) kill();

    // A command may finish without reading all it was given, and its exit code is then the answer. If
    // what we were reading from fails, it sees a short input; the caller knows why.
    const feed = async () => {
      const sink = opts.stdin && (await handle.takeStdin());
      if (!opts.stdin || !sink) return;
      try {
        for await (const chunk of opts.stdin) await sink.write(chunk);
      } finally {
        await sink.close();
      }
    };
    feed().catch(() => {});

    let code: number | null = null;
    try {
      for (;;) {
        const event = await Promise.race([handle.recv(), gone]);
        if (!event) break;
        if (event.kind === 'exited') {
          code = event.code;
          break;
        }
        if (event.kind === 'stdout' || event.kind === 'stderr') {
          await opts.onOutput?.(Buffer.from(event.data), event.kind);
        }
      }
    } catch (err) {
      kill();
      throw err;
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', kill);
      await killing;
    }
    if (code === null && !cut) {
      throw new BoxesError(
        'unavailable',
        'The sandbox stopped before this finished, most likely because it ran out of memory. Saved files are safe.',
      );
    }
    return { code: cut ? null : code, timedOut };
  }

  async stat(path: string): ReturnType<Vm['stat']> {
    const fs = this.sandbox.fs();
    try {
      const { kind, size } = await within(FILE_MS, 'opening the file', fs.stat(path));
      return { kind: kind === 'file' || kind === 'directory' ? kind : 'other', size };
    } catch (err) {
      if (/no such file|not a directory/i.test(String(err))) return null;
      throw fileError(err);
    }
  }

  async readFile(path: string, maxBytes: number): Promise<Buffer> {
    const read = async () => {
      const stream = await this.sandbox.fs().readStream(path);
      const chunks: Buffer[] = [];
      let size = 0;
      // Leaving the loop early closes the stream.
      for await (const chunk of stream) {
        size += chunk.length;
        if (size > maxBytes) throw new Error(`the file is larger than ${maxBytes} bytes`);
        chunks.push(Buffer.from(chunk));
      }
      return Buffer.concat(chunks);
    };
    return within(FILE_MS, 'reading the file', read()).catch((err: unknown) => {
      throw fileError(err);
    });
  }

  async writeFile(path: string, data: string | Buffer): Promise<void> {
    await within(FILE_MS, 'writing the file', this.sandbox.fs().write(path, data)).catch(
      (err: unknown) => {
        throw fileError(err);
      },
    );
  }
}

const missing = (err: unknown): boolean => err instanceof SandboxNotFoundError;

/** Call after `MSB_HOME` is set. */
export function microsandboxHost(): VmHost {
  return {
    problem() {
      try {
        accessSync('/dev/kvm', constants.R_OK | constants.W_OK);
        return null;
      } catch {
        return 'this machine cannot run sandboxes right now (no access to /dev/kvm)';
      }
    },

    async running() {
      const names: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await Sandbox.listWith((l) =>
          cursor ? l.limit(100).cursor(cursor) : l.limit(100),
        );
        for (const s of page.sandboxes) if ((await s.status()) === 'running') names.push(s.name);
        cursor = page.nextCursor;
      } while (cursor);
      return names;
    },

    async boot(spec) {
      const existing = await Sandbox.get(spec.name).catch((err: unknown) => {
        if (missing(err)) return null;
        throw err;
      });
      let sandbox: Sandbox;
      if (!existing) {
        const builder = Sandbox.builder(spec.name)
          .image(IMAGE)
          .cpus(spec.cpus)
          .memory(spec.memoryMb)
          .rootDisk(spec.diskMb)
          .hostname('sunny')
          .detached(true)
          .network((n) => n.policy(networkPolicy()));
        for (const { host, guest } of spec.ports ?? []) builder.portBind('127.0.0.1', host, guest);
        sandbox = await builder.create();
      } else if ((await existing.status()) === 'running') {
        return new MicrosandboxVm(existing);
      } else {
        sandbox = await Sandbox.startDetached(spec.name);
      }
      // By default a crash can lose the last half minute of writes. This makes it about six seconds.
      await sandbox
        .exec('sh', [
          '-c',
          'echo 100 > /proc/sys/vm/dirty_writeback_centisecs; echo 100 > /proc/sys/vm/dirty_expire_centisecs',
        ])
        .catch(() => {});
      return new MicrosandboxVm(sandbox);
    },

    async stop(name) {
      try {
        const sandbox = await Sandbox.get(name);
        if ((await sandbox.status()) !== 'running') return;
        await sandbox.stopWithTimeout(STOP_MS).catch(() => sandbox.killWithTimeout(STOP_MS));
      } catch (err) {
        if (!missing(err)) throw err;
      }
    },

    async destroy(name) {
      try {
        await (await Sandbox.get(name)).destroy({ force: true, timeoutMs: STOP_MS });
      } catch (err) {
        if (!missing(err)) throw err;
      }
    },
  };
}
