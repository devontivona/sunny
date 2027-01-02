import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { accountName, accountsOf, type Account } from '../accounts/directory.js';
import { stateDir, type SunnyConfig } from '../config/index.js';
import { renderTemplate, readSeedFile } from '../agentDir.js';
import { commitState } from '../state/index.js';
import { accountMemoryDir, familyMemoryDir, memoryRoot, sortedMarker } from './index.js';

/**
 * Sort the memory files from before accounts into whose they are, from a list Devon has approved.
 * It copies: the originals are never changed or deleted. Owners go on reading them until the last
 * step writes the marker, so a run that stops halfway leaves everything as it was.
 *
 * Run it with Sunny stopped. Sunny edits these files daily, so each entry carries the hash of the
 * file the list was made from, and any difference refuses the whole run.
 */

/**
 * Where something goes: one account, one family, `owners` (the how-to notes owners share) or
 * `sunny` (how Sunny operates: SUNNY.md for lines from a core file, owners' notes for a topic).
 * `leave` says out loud that it goes nowhere.
 */
export type SortTarget = `account:${string}` | `family:${string}` | 'owners' | 'sunny' | 'leave';

export interface SortEntry {
  /** Relative to `state/memory/`; a schedule is `schedules/<name>.md`, relative to `state/`. */
  file: string;
  /** From `sortHash`, of the file the list was made from. */
  sha256: string;
  /** The whole file, or `split`. */
  to: string;
  /** Line ranges like `1-5,9`, counted from 1. A line may go to several targets. */
  splits?: { to: string; lines: string }[] | null;
}

export interface SortResult {
  /** Every file written, with what it now holds. Relative to `state/`. */
  written: { file: string; chars: number }[];
  /** Core files over their cap. They still load; the next write to one has to trim it. */
  overCap: string[];
}

/** A file's hash. A schedule's ignores its `account:` line, which the cutover adds. */
export function sortHash(file: string, body: string): string {
  const text = file.startsWith('schedules/') ? body.replace(ACCOUNT_LINE, '$1') : body;
  return createHash('sha256').update(text).digest('hex');
}

const ACCOUNT_LINE = /^(---\r?\n(?:(?!---)[^\n]*\n)*?)account:[^\n]*\n/;

/**
 * Apply an approved list. `names` says what the list's own words mean, like
 * `{ devon: 'account:owner', family: 'family:fam_home' }`. Throws, having written nothing, when a
 * file changed, is missing or is not in the list, or when a line is left out.
 */
export async function sortMemory(
  config: SunnyConfig,
  entries: SortEntry[],
  names: Record<string, SortTarget> = {},
  options: { dryRun?: boolean; backup?: string } = {},
): Promise<SortResult> {
  const root = memoryRoot(config.runtimeDir);
  const state = stateDir(config.runtimeDir);
  if (existsSync(sortedMarker(config.runtimeDir))) throw new Error('memory is already sorted');
  const people = accountsOf(config);

  const target = (word: string): SortTarget => {
    const to = names[word] ?? word;
    const [kind, id] = [to.split(':')[0], to.slice(to.indexOf(':') + 1)];
    if (to === 'owners' || to === 'sunny' || to === 'leave') return to;
    if (kind === 'account' && people.byId(id)) return to as SortTarget;
    if (kind === 'family' && people.family(id)) return to as SortTarget;
    throw new Error(`'${word}' is not an account or a family here`);
  };

  const read = (entry: SortEntry): string => {
    const path = join(entry.file.startsWith('schedules/') ? state : root, entry.file);
    if (!SOURCE.test(entry.file) || !existsSync(path)) throw new Error(`no file ${entry.file}`);
    const body = readFileSync(path, 'utf8');
    if (sortHash(entry.file, body) !== entry.sha256)
      throw new Error(`${entry.file} changed since the list was made`);
    return body;
  };

  const listed = new Set(entries.map((e) => e.file));
  if (listed.size !== entries.length) throw new Error('a file is in the list twice');
  const missed = sourceFiles(root).filter((f) => !listed.has(f));
  if (missed.length > 0) throw new Error(`not in the list: ${missed.join(', ')}`);

  /** What each new file gains, and each destination's topics. */
  const gains = new Map<string, string[]>();
  const indexes = new Map<string, { topics: Map<string, Share>; notes: string[] }>();
  /** INDEX lines that describe a topic, and where the list sends each. */
  const hooks = new Map<string, { line: string; dirs: Set<string> }>();
  const schedules = new Map<string, string>();
  const at = (to: SortTarget) => placeOf(config, to);
  const gain = (path: string, text: string) =>
    gains.set(path, [...(gains.get(path) ?? []), text.trim()]);
  const indexOf = (dir: string) => {
    const index = indexes.get(dir) ?? { topics: new Map<string, Share>(), notes: [] as string[] };
    indexes.set(dir, index);
    return index;
  };

  const topicNames = new Set(sourceFiles(root).flatMap((f) => TOPIC.exec(f)?.slice(1) ?? []));
  /** Every line that must turn up in one of the new files. */
  const owed: { file: string; n: number; line: string }[] = [];

  for (const entry of entries) {
    const body = read(entry);
    if (entry.file.startsWith('schedules/')) {
      const to = target(entry.to);
      if (to === 'leave') continue;
      if (!to.startsWith('account:')) throw new Error(`${entry.file} must belong to one account`);
      const line = `account: "${to.slice('account:'.length)}"\n`;
      const bare = body.replace(ACCOUNT_LINE, '$1');
      schedules.set(
        join(state, entry.file),
        bare.replace(/^---\r?\n/, (open) => open + line),
      );
      continue;
    }
    const topic = TOPIC.exec(entry.file)?.[1];
    const shares = parts(entry, body, target);
    const left = new Set(shares.flatMap((s) => (s.to === 'leave' ? s.text.split('\n') : [])));
    body.split('\n').forEach((line, i) => {
      const title = entry.file === 'INDEX.md' && INDEX_TITLE.test(line.trim());
      if (line.trim() && !title && !left.has(line)) owed.push({ file: entry.file, n: i + 1, line });
    });
    for (const { to, text, whole } of shares) {
      if (to === 'leave' || !text.trim()) continue;
      const place = at(to);
      if (entry.file === 'INDEX.md') {
        // A line about a topic goes where the topic goes, below.
        for (const line of text.split('\n')) {
          if (!line.trim() || INDEX_TITLE.test(line.trim())) continue;
          const slug = INDEX_SLUG.exec(line)?.[1];
          if (!slug || !topicNames.has(slug)) {
            indexOf(place.dir).notes.push(line);
            continue;
          }
          const hook = hooks.get(slug) ?? { line, dirs: new Set<string>() };
          hooks.set(slug, hook);
          hook.dirs.add(place.dir);
        }
      } else if (topic) {
        gain(join(place.dir, 'topics', `${topic}.md`), text);
        indexOf(place.dir).topics.set(topic, { whole, size: text.length, to });
      } else if (to === 'sunny' || (place.core && to.startsWith('account:'))) {
        gain(to === 'sunny' ? join(place.dir, 'SUNNY.md') : join(place.dir, 'USER.md'), text);
      } else {
        // Families and owners' notes have topics only.
        gain(join(place.dir, 'topics', `${GENERAL}.md`), text);
        indexOf(place.dir).topics.set(GENERAL, { whole: false, size: 0, to });
      }
    }
  }

  // A split topic's old line goes where the list sends it, if the topic went there too, else with
  // its largest part that isn't one person's. The other parts get a stub.
  const described = new Map<string, Set<string>>();
  for (const [slug, hook] of hooks) {
    const held = [...indexes].flatMap(([dir, { topics }]) => {
      const share = topics.get(slug);
      return share ? [{ dir, ...share }] : [];
    });
    const sent = held.filter((h) => h.whole || hook.dirs.has(h.dir));
    const [largest] = held.sort(
      (a, b) =>
        Number(a.to.startsWith('account:')) - Number(b.to.startsWith('account:')) ||
        b.size - a.size,
    );
    const dirs = sent.length > 0 ? sent : largest ? [largest] : [];
    described.set(slug, new Set(dirs.map((d) => d.dir)));
  }

  const files = new Map<string, string>();
  for (const [path, texts] of gains) files.set(path, joined(existing(path), texts));
  for (const [dir, { topics, notes }] of indexes) {
    const path = join(dir, 'INDEX.md');
    const now = existing(path) || readSeedFile('memory', 'INDEX.md');
    const has = new Set(now.split('\n').map((l) => INDEX_SLUG.exec(l)?.[1]));
    const lines = [...topics.keys()].flatMap((slug) => {
      if (described.get(slug)?.has(dir)) return hooks.get(slug)!.line;
      if (has.has(slug)) return [];
      if (slug === GENERAL) return `- ${GENERAL}: notes from before accounts`;
      return `- ${slug}: (stub — auto-added; describe this topic)`;
    });
    files.set(path, joined(now, [...new Set([...lines, ...notes])]));
  }

  // Owners' core files must all exist before they become the ones that are read.
  const owners = people.all().filter((a) => a.role === 'owner');
  for (const [path, seed] of coreSeeds(config, owners))
    if (!files.has(path) && !existsSync(path)) files.set(path, seed);

  const kept = new Set([...files.values()].flatMap((body) => body.split('\n').map(trimmed)));
  const lost = owed.filter(({ line }) => !kept.has(trimmed(line)));
  if (lost.length > 0)
    throw new Error(`would lose ${lost.map((l) => `${l.file} line ${l.n}`).join(', ')}`);

  const caps: [RegExp, number][] = [
    [/\/USER\.md$/, config.memory.userMaxChars],
    [/\/SUNNY\.md$/, config.memory.sunnyMaxChars],
    [/\/INDEX\.md$/, config.memory.indexMaxChars],
  ];
  const overCap = [...files].flatMap(([path, body]) =>
    caps.some(([core, cap]) => core.test(path) && body.length > cap)
      ? [path.slice(state.length + 1)]
      : [],
  );
  const all = [...files, ...schedules];
  const written = all.map(([path, body]) => ({
    file: path.slice(state.length + 1),
    chars: body.length,
  }));
  if (options.dryRun) return { written, overCap };

  for (const [path, body] of all) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body, { mode: 0o644 });
  }
  const marker = sortedMarker(config.runtimeDir);
  mkdirSync(dirname(marker), { recursive: true });
  writeFileSync(
    marker,
    `${JSON.stringify({ at: new Date().toISOString(), backup: options.backup, written }, null, 2)}\n`,
  );
  await commitState(config.runtimeDir, 'memory: sort by account', ['memory/', 'schedules/']);
  return { written, overCap };
}

const SOURCE = /^(?:USER\.md|SUNNY\.md|INDEX\.md|(?:topics|people|schedules)\/[\w-]+\.md)$/;
const TOPIC = /^topics\/([\w-]+)\.md$/;
/** INDEX's heading and its italic note, which every new INDEX starts with. */
const INDEX_TITLE = /^(?:# |_.*_$)/;
/** What an INDEX line is about: `- news: …` or `- news — …`. */
const INDEX_SLUG = /^\s*-\s+([a-z0-9][\w-]*)\s*(?::|—|–|$)/i;
interface Share {
  whole: boolean;
  size: number;
  to: SortTarget;
}
const trimmed = (line: string) => line.trim();
/** Where lines of a profile or of SUNNY.md go when the destination has no such file. */
const GENERAL = 'general';

/** The files that have to be accounted for. */
export function sourceFiles(root: string): string[] {
  const inDir = (dir: string) =>
    existsSync(join(root, dir))
      ? readdirSync(join(root, dir))
          .filter((f) => f.endsWith('.md'))
          .map((f) => `${dir}/${f}`)
      : [];
  return [
    ...['USER.md', 'SUNNY.md', 'INDEX.md'].filter((f) => existsSync(join(root, f))),
    ...inDir('topics'),
    ...inDir('people'),
  ];
}

function placeOf(config: SunnyConfig, to: SortTarget): { dir: string; core: boolean } {
  const id = to.slice(to.indexOf(':') + 1);
  if (to.startsWith('account:'))
    return { dir: accountMemoryDir(config.runtimeDir, id), core: true };
  if (to.startsWith('family:')) return { dir: familyMemoryDir(config.runtimeDir, id), core: false };
  return { dir: join(memoryRoot(config.runtimeDir), 'owners'), core: false };
}

/** What each target gets of a file. Throws if that leaves any line with writing on it behind. */
function parts(
  entry: SortEntry,
  body: string,
  target: (word: string) => SortTarget,
): { to: SortTarget; text: string; whole: boolean }[] {
  if (!entry.splits?.length) {
    if (entry.to === 'split') throw new Error(`${entry.file} is split, but into nothing`);
    return [{ to: target(entry.to), text: body, whole: true }];
  }
  if (entry.to !== 'split') throw new Error(`${entry.file} has both one target and splits`);
  const lines = body.split('\n');
  const taken = new Map<SortTarget, Set<number>>();
  for (const split of entry.splits) {
    const to = target(split.to);
    const set = taken.get(to) ?? new Set<number>();
    taken.set(to, set);
    for (const range of split.lines.split(',')) {
      const m = /^\s*(\d+)(?:-(\d+))?\s*$/.exec(range);
      const [from, through] = [Number(m?.[1]), Number(m?.[2] ?? m?.[1])];
      if (!m || from < 1 || through < from || through > lines.length)
        throw new Error(`${entry.file} has no lines '${range}'`);
      for (let n = from; n <= through; n++) set.add(n);
    }
  }
  const left = lines.flatMap((line, i) =>
    line.trim() && ![...taken.values()].some((set) => set.has(i + 1)) ? [i + 1] : [],
  );
  if (left.length > 0) throw new Error(`${entry.file} leaves out lines ${left.join(', ')}`);
  return [...taken].map(([to, set]) => ({
    to,
    text: lines.filter((_, i) => set.has(i + 1)).join('\n'),
    whole: false,
  }));
}

function coreSeeds(config: SunnyConfig, owners: Account[]): [string, string][] {
  const index = readSeedFile('memory', 'INDEX.md');
  return [
    [join(memoryRoot(config.runtimeDir), 'owners', 'SUNNY.md'), readSeedFile('memory', 'SUNNY.md')],
    ...owners.flatMap((a): [string, string][] => {
      const dir = accountMemoryDir(config.runtimeDir, a.id);
      const user = renderTemplate(readSeedFile('memory', 'USER.md'), { name: accountName(a) });
      return [
        [join(dir, 'USER.md'), user],
        [join(dir, 'INDEX.md'), index],
      ];
    }),
  ];
}

const existing = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8') : '');

/** What was there first, then what it lacks: a second try after a crash adds nothing twice. */
function joined(before: string, texts: string[]): string {
  let out = before.trimEnd();
  for (const text of texts)
    if (text && !`\n${out}\n`.includes(`\n${text}\n`)) out = out ? `${out}\n${text}` : text;
  return `${out}\n`;
}
