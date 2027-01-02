import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { accountsOf, HOME_FAMILY } from '../accounts/directory.js';
import { stateDir, type SunnyConfig } from '../config/index.js';
import { commitState } from '../state/index.js';
import { memoryRoot, sortedMarker } from './index.js';
import {
  sortHash,
  sortMemory,
  sourceFiles,
  type SortEntry,
  type SortResult,
  type SortTarget,
} from './migrate.js';

/**
 * `sunny memory sort` and `unsort`: the one-time move to memory per account (./migrate.ts), run by
 * hand with Sunny stopped. The list was approved against an earlier commit of `state/`, so its line
 * numbers are carried forward to today's files through git, and lines written since are placed too.
 */

/** As approved: a `SortEntry` with no hash, and line numbers of the file at `base`. */
type ApprovedEntry = Omit<SortEntry, 'sha256'>;

/** Lines the list doesn't know, and where they were put. Line numbers are today's. */
export interface Placed {
  file: string;
  lines: number[];
  to: string[];
}

export interface Cutover extends SortResult {
  /** Files and lines sorted, by the list's own words. A line can go to several. */
  counts: Record<string, { files: number; lines: number }>;
  placed: Placed[];
  schedules: number;
  backup: string | null;
}

/** The list's words: each owner by first name, and the family they are all in. */
function namesIn(config: SunnyConfig): Record<string, SortTarget> {
  const owners = accountsOf(config)
    .all()
    .filter((a) => a.role === 'owner' && a.name);
  return {
    ...Object.fromEntries(
      owners.map((a) => [a.name!.toLowerCase(), `account:${a.id}` as SortTarget]),
    ),
    family: `family:${HOME_FAMILY.id}`,
  };
}

export async function runCutover(
  config: SunnyConfig,
  list: ApprovedEntry[],
  base: string,
  options: { dryRun?: boolean } = {},
): Promise<Cutover> {
  if (existsSync(sortedMarker(config.runtimeDir))) throw new Error('memory is already sorted');
  const names = namesIn(config);
  const { entries, placed, counts } = carryForward(config, list, base, names);
  // Everything that can be refused is refused here, before anything is written.
  const plan = await sortMemory(config, entries, names, { dryRun: true });

  const schedules = entries.filter((e) => isSchedule(e.file)).length;
  const done = { ...plan, counts, placed, schedules };
  if (options.dryRun) return { ...done, backup: null };

  const backup = backUp(config);
  await sortMemory(config, entries, names, { backup });
  return { ...done, backup };
}

/**
 * Undo it: owners go back to the files from before, which were never changed. The sorted ones are
 * taken away, after a backup that keeps whatever was written to them since. Schedules keep their
 * account, which the code before accounts ignores and the code after needs.
 */
export async function undoCutover(
  config: SunnyConfig,
): Promise<{ removed: number; backup: string }> {
  const marker = sortedMarker(config.runtimeDir);
  if (!existsSync(marker)) throw new Error('memory is not sorted');
  const sorted = JSON.parse(readFileSync(marker, 'utf8')) as SortResult & { backup?: string };
  const state = stateDir(config.runtimeDir);
  if (!sorted.backup || !existsSync(sorted.backup))
    throw new Error(`the backup from before is gone: ${sorted.backup}`);
  const backup = backUp(config);
  rmSync(marker); // first: from here on, owners read the old files
  const files = sorted.written.map((w) => w.file).filter((f) => f.startsWith('memory/'));
  for (const file of files) {
    const before = join(sorted.backup, file);
    if (existsSync(before)) writeFileSync(join(state, file), readFileSync(before));
    else rmSync(join(state, file), { force: true });
  }
  await commitState(config.runtimeDir, 'memory: undo sort by account', ['memory/']);
  return { removed: files.length, backup };
}

/** A copy of all of `state/`, history included, that only this user can read. */
function backUp(config: SunnyConfig): string {
  const dir = join(config.runtimeDir, 'backups');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, `state-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  mkdirSync(path, { mode: 0o700 });
  cpSync(stateDir(config.runtimeDir), path, { recursive: true, errorOnExist: true, force: false });
  return path;
}

const isSchedule = (file: string) => file.startsWith('schedules/');
const count = (body: string) => body.replace(/\n$/, '').split('\n').length;

/** The approved list, restated for today's files. */
function carryForward(
  config: SunnyConfig,
  list: ApprovedEntry[],
  base: string,
  names: Record<string, SortTarget>,
): Pick<Cutover, 'placed' | 'counts'> & { entries: SortEntry[] } {
  const state = stateDir(config.runtimeDir);
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: state, encoding: 'utf8', maxBuffer: 1 << 28 });
  const isOnes = (to: string) => (names[to] ?? to).startsWith('account:');
  const placed: Placed[] = [];
  const counts: Cutover['counts'] = {};
  const sorted = (file: string, sha256: string, lines: string[][]): SortEntry => {
    const shares = new Map<string, number[]>();
    lines.forEach((to, n) => {
      for (const t of to) shares.set(t, [...(shares.get(t) ?? []), n]);
    });
    for (const [to, ns] of shares) {
      const c = (counts[to] ??= { files: 0, lines: 0 });
      c.files += 1;
      c.lines += ns.length;
    }
    const splits = [...shares].map(([to, ns]) => ({ to, lines: ns.join(',') }));
    return splits.length === 1
      ? { file, sha256, to: splits[0]!.to }
      : { file, sha256, to: 'split', splits };
  };

  const entries = list.map((entry): SortEntry => {
    const path = isSchedule(entry.file) ? entry.file : `memory/${entry.file}`;
    if (!/^[\w/-]+\.md$/.test(path) || !existsSync(join(state, path)))
      throw new Error(`no file ${entry.file}`);
    const body = readFileSync(join(state, path), 'utf8');
    const sha256 = sortHash(entry.file, body);
    if (isSchedule(entry.file)) return { file: entry.file, sha256, to: entry.to };

    const old = git('show', `${base}:${path}`);
    const was = targetsByLine(entry, old);
    const now: string[][] = [];
    const added = new Map<string, Placed>();
    const place = (n: number, to: string[]) => {
      now[n] = to;
      const key = to.join();
      const group = added.get(key) ?? { file: entry.file, lines: [], to };
      group.lines.push(n);
      added.set(key, group);
    };
    let [from, to] = [1, 1]; // the next line of each side
    const copyUntil = (end: number) => {
      while (from < end) now[to++] = was[from++]!;
    };
    for (const [oldAt, oldCount, newAt, newCount] of hunks(
      git('diff', '-U0', '--no-color', '--no-ext-diff', '--no-renames', base, '--', path),
    )) {
      copyUntil(oldCount === 0 ? oldAt + 1 : oldAt);
      if (newCount > 0 && to !== newAt) throw new Error(`could not follow ${entry.file}`);
      const replaced = was.slice(oldAt, oldAt + oldCount);
      const same = new Set(replaced.map((t) => t.join())).size === 1;
      for (let i = 0; i < newCount; i++) {
        // A line rewritten in place stays whose it was. A new one goes where most can see it.
        const kept = same ? replaced[0] : oldCount === newCount ? replaced[i] : undefined;
        place(to++, kept?.length ? kept : [widest(was, isOnes)]);
      }
      from += oldCount;
    }
    copyUntil(count(old) + 1);
    if (to - 1 !== count(body)) throw new Error(`could not follow ${entry.file}`);
    placed.push(...added.values());
    return sorted(entry.file, sha256, now);
  });

  // Files written since: the family's, whole.
  const listed = new Set(list.map((e) => e.file));
  for (const file of sourceFiles(memoryRoot(config.runtimeDir)).filter((f) => !listed.has(f))) {
    const body = readFileSync(join(memoryRoot(config.runtimeDir), file), 'utf8');
    const lines = Array.from({ length: count(body) }, (_, i) => i + 1);
    placed.push({ file, lines, to: ['family'] });
    entries.push(sorted(file, sortHash(file, body), [[], ...lines.map(() => ['family'])]));
  }
  return { entries, placed, counts };
}

/** Where each line of a file goes, from 1. Refuses a list that misses or oversteps a line. */
function targetsByLine(entry: ApprovedEntry, body: string): string[][] {
  const length = count(body);
  const all: string[][] = Array.from({ length: length + 1 }, () => []);
  const splits =
    entry.to === 'split' ? (entry.splits ?? []) : [{ to: entry.to, lines: `1-${length}` }];
  for (const { to, lines } of splits)
    for (const range of lines.split(',')) {
      const m = /^\s*(\d+)(?:-(\d+))?\s*$/.exec(range);
      const [a, b] = [Number(m?.[1]), Number(m?.[2] ?? m?.[1])];
      if (!m || a < 1 || b < a || b > length)
        throw new Error(`${entry.file} had no lines '${range}' at that commit`);
      for (let n = a; n <= b; n++) all[n]!.push(to);
    }
  const missed = body
    .split('\n')
    .flatMap((l, i) => (l.trim() && !all[i + 1]?.length ? [i + 1] : []));
  if (missed.length > 0) throw new Error(`the list leaves out ${entry.file} ${missed.join(', ')}`);
  return all;
}

/** The target with most of the file, leaving out anyone's own, or the family. */
function widest(was: string[][], isOnes: (to: string) => boolean): string {
  const sizes = new Map<string, number>();
  for (const to of was.flat())
    if (!isOnes(to) && to !== 'leave') sizes.set(to, (sizes.get(to) ?? 0) + 1);
  return [...sizes].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'family';
}

/** `[oldStart, oldCount, newStart, newCount]` of each change. */
function hunks(diff: string): [number, number, number, number][] {
  return [...diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)].map((m) => [
    Number(m[1]),
    Number(m[2] ?? 1),
    Number(m[3]),
    Number(m[4] ?? 1),
  ]);
}

/** What to print: where things went, never what they say. */
export function cutoverSummary(r: Cutover): string {
  const ranges = (ns: number[]) => {
    const runs: [number, number][] = [];
    for (const n of ns) {
      const last = runs.at(-1);
      if (last && n === last[1] + 1) last[1] = n;
      else runs.push([n, n]);
    }
    return runs.map(([a, b]) => (a === b ? a : `${a}-${b}`)).join(',');
  };
  return [
    r.backup ? `Sorted. Backup: ${r.backup}` : 'Dry run: nothing was written.',
    ...Object.entries(r.counts).map(([to, c]) => `  ${to}: ${c.lines} lines from ${c.files} files`),
    `  schedules given an account: ${r.schedules}`,
    `  files ${r.backup ? 'written' : 'to write'}: ${r.written.length}`,
    `Changed since the list was approved: ${r.placed.length || 'nothing'}`,
    ...r.placed.map((p) => `  ${p.file} ${ranges(p.lines)} -> ${p.to.join(', ')}`),
    `Over their size limit (they load, but must be trimmed at the next write): ${r.overCap.length}`,
    ...r.overCap.map((f) => `  ${f}`),
  ].join('\n');
}
