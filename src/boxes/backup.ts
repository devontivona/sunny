import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import { once } from 'node:events';
import { join } from 'node:path';
import type { Vm } from './vm.js';
import { HOME } from './workshop.js';

/** Copies of what people would miss, one compressed file each. They are written and kept as they come
 *  out of the sandbox and never unpacked on this machine, only back inside one. */

const KEEP = 3;
const MAX_BYTES = 2 * 1024 * 1024 * 1024;
const COPY_MS = 20 * 60_000;
const SUFFIX = '.tar.gz';

/** What a workshop can download again. */
const SKIP = [
  'node_modules',
  '.npm',
  '.cache',
  '.venv',
  'venv',
  '__pycache__',
  '.cargo',
  '.rustup',
];

export type Saved = 'home' | 'data';

const folder = (kind: Saved): string => (kind === 'home' ? HOME : '/data');

export class Backups {
  constructor(private readonly dir: string) {}

  /** Oldest first. */
  async list(box: string): Promise<string[]> {
    const files = await readdir(join(this.dir, box)).catch(() => []);
    return files.filter((f) => f.endsWith(SUFFIX)).sort();
  }

  async save(box: string, kind: Saved, vm: Vm, now = new Date()): Promise<void> {
    const dir = join(this.dir, box);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, now.toISOString().replace(/[:.]/g, '-') + SUFFIX);
    const part = `${file}.part`;
    const out = createWriteStream(part, { mode: 0o600 });
    const stop = new AbortController();
    out.on('error', (err) => stop.abort(err));
    let bytes = 0;
    let errors = '';
    try {
      const { code } = await vm.run(
        [
          'tar',
          '-C',
          folder(kind),
          ...(kind === 'home' ? SKIP.map((name) => `--exclude=${name}`) : []),
          '-czf',
          '-',
          '.',
        ],
        {
          timeoutMs: COPY_MS,
          signal: stop.signal,
          onOutput: async (chunk, from) => {
            if (from === 'stderr') {
              errors = (errors + chunk).slice(-300);
              return;
            }
            bytes += chunk.length;
            if (bytes > MAX_BYTES) stop.abort(new Error('over the 2 GB limit for a backup'));
            else if (!out.write(chunk))
              await once(out, 'drain', { signal: stop.signal }).catch(() => {});
          },
        },
      );
      if (stop.signal.aborted) throw stop.signal.reason;
      // 1 = a file changed while being read.
      if (code !== 0 && code !== 1) throw new Error(errors.trim() || 'it stopped early');
      out.end();
      await once(out, 'close');
      await rename(part, file);
    } catch (err) {
      out.destroy();
      await rm(part, { force: true });
      throw err;
    }
    for (const old of (await this.list(box)).slice(0, -KEEP)) {
      await rm(join(dir, old), { force: true });
    }
  }

  /** Put the newest one back over what is there. Null if there is none. */
  async restore(box: string, kind: Saved, vm: Vm): Promise<string | null> {
    const newest = (await this.list(box)).at(-1);
    if (!newest) return null;
    let errors = '';
    const { code } = await vm.run(['tar', '-C', folder(kind), '-xzf', '-'], {
      timeoutMs: COPY_MS,
      stdin: createReadStream(join(this.dir, box, newest)),
      onOutput: (chunk) => void (errors = (errors + chunk).slice(-300)),
    });
    if (code !== 0) throw new Error(`could not restore ${newest}: ${errors.trim()}`);
    return newest;
  }

  async erase(box: string): Promise<void> {
    await rm(join(this.dir, box), { recursive: true, force: true });
  }

  /** Backups outlive the app they came from, but not for ever. */
  async eraseOld(keep: (box: string) => boolean, olderThanMs: number): Promise<void> {
    if (!existsSync(this.dir)) return;
    for (const box of await readdir(this.dir)) {
      if (keep(box)) continue;
      const { mtimeMs } = await stat(join(this.dir, box));
      if (Date.now() - mtimeMs > olderThanMs) await this.erase(box);
    }
  }
}
