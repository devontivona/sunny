import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { readSeedFile, renderTemplate } from '../agentDir.js';
import {
  accountName,
  accountSlug,
  accountsOf,
  OWNER_ACCOUNT_ID,
  type Account,
} from '../accounts/directory.js';
import type { Scope } from '../accounts/scope.js';
import { stateDir, type SunnyConfig } from '../config/index.js';
import { normalize } from '../gateway/auth.js';
import { sanitizeSlug } from '../slug.js';
import { commitState, initStateRepo } from '../state/index.js';

/**
 * Where memory lives (`~/.sunny/state/memory/`, in the state repo):
 *
 *   accounts/<slug>/   one person's USER, INDEX and topics/. Members also have their own SUNNY.
 *   owners/            what owners share: SUNNY, and topics/ on running this host, with an INDEX
 *   families/<id>/     what a family shares
 *
 * Until Devon approves the sorted list (`./migrate.ts`), owners still use the files from before
 * accounts: USER.md is Devon's, people/<id>.md is another owner's, and SUNNY, INDEX and topics/ are
 * both of theirs. Members never see those.
 */
export interface MemoryPaths {
  /** Their profile. A group has none. */
  USER: string | null;
  SUNNY: string;
  INDEX: string;
  topicsDir: string;
  /** Owners only: how-to and operations notes. Null when INDEX and topics/ are already those. */
  shared: { INDEX: string; topicsDir: string } | null;
}

export function memoryRoot(runtimeDir: string): string {
  return join(stateDir(runtimeDir), 'memory');
}

/** Written last by the migration: once it exists, owners read the sorted files. */
export function sortedMarker(runtimeDir: string): string {
  return join(memoryRoot(runtimeDir), 'accounts', 'SORTED.json');
}

export function accountMemoryDir(runtimeDir: string, accountId: string): string {
  return join(memoryRoot(runtimeDir), 'accounts', accountSlug(accountId));
}

export function familyMemoryDir(runtimeDir: string, familyId: string): string {
  return join(memoryRoot(runtimeDir), 'families', accountSlug(familyId));
}

/** The only way to a memory file: every path comes from whose run it is. */
export function memoryPaths(config: SunnyConfig, scope: Scope): MemoryPaths {
  const root = memoryRoot(config.runtimeDir);
  const sorted = existsSync(sortedMarker(config.runtimeDir));
  const owners = join(root, 'owners');
  const shared = { INDEX: join(owners, 'INDEX.md'), topicsDir: join(owners, 'topics') };
  if (scope.kind === 'group')
    return sorted
      ? { USER: null, SUNNY: join(owners, 'SUNNY.md'), ...shared, shared: null }
      : { USER: null, ...legacyPaths(root), shared };
  const { account } = scope;
  const own = accountMemoryDir(config.runtimeDir, account.id);
  const sortedPaths = {
    USER: join(own, 'USER.md'),
    SUNNY: join(own, 'SUNNY.md'),
    INDEX: join(own, 'INDEX.md'),
    topicsDir: join(own, 'topics'),
  };
  if (account.role !== 'owner') return { ...sortedPaths, shared: null };
  if (sorted) return { ...sortedPaths, SUNNY: join(owners, 'SUNNY.md'), shared };
  return { USER: legacyProfile(root, account), ...legacyPaths(root), shared };
}

const legacyPaths = (root: string) => ({
  SUNNY: join(root, 'SUNNY.md'),
  INDEX: join(root, 'INDEX.md'),
  topicsDir: join(root, 'topics'),
});

function legacyProfile(root: string, account: Account): string {
  if (account.id === OWNER_ACCOUNT_ID) return join(root, 'USER.md');
  const files = [account.id, ...account.identities].map((i) =>
    join(root, 'people', `${personId(i)}.md`),
  );
  return files.find((f) => existsSync(f)) ?? files[0]!;
}

const topicFile = (dir: string, name: string) => join(dir, `${sanitizeTopic(name)}.md`);

/** Restrict topic names to a safe slug — prevents path traversal (shares the one `sanitizeSlug`
 *  canonicalizer with the MCP/credential/skill normalizers). */
export function sanitizeTopic(name: string): string {
  return sanitizeSlug(name, 'topic name');
}

/**
 * Stable, filesystem-safe id for a per-person profile doc (multiplayer-family D3), derived from a
 * normalized identity (the same key the authorizer matches on). Phones/emails reduce to a slug,
 * e.g. `+1 (719) 314-6820` → `17193146820`, `kate@x.com` → `kate-x-com`.
 */
export function personId(identity: string): string {
  // Canonicalize the identity through the SAME shared normalizer the authorizer uses (the
  // ownership source of truth), so formatting variants of one phone/email map to the SAME doc.
  // Then slug to a filesystem-safe id: the `+` a normalized phone carries is a leading char that
  // the slug drops, so a phone still reduces to digits and an email to `local-domain-tld` —
  // identical on-disk keys to the prior hand-mirrored normalization.
  const base = normalize(identity);
  const slug = base.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (!slug) throw new Error(`invalid person identity: ${identity}`);
  return slug;
}

/** The always-on core, loaded fresh each run (agent-memory D3). */
export interface MemoryCore {
  /** Null in a group, where nobody's profile belongs. */
  user: string | null;
  sunny: string;
  index: string;
  /** Owners' shared INDEX, when it is a separate file. */
  shared: string | null;
}

export function loadCore(paths: MemoryPaths): MemoryCore {
  return {
    user: paths.USER && readIfExists(paths.USER),
    sunny: readIfExists(paths.SUNNY),
    index: readIfExists(paths.INDEX),
    shared: paths.shared && readIfExists(paths.shared.INDEX),
  };
}

/** What a topic owners share is called in the tools: `owners:<name>`. */
const OWNERS = 'owners:';

/** One of their own topics, else one owners share. */
export function readTopic(paths: MemoryPaths, name: string): string | null {
  const asked = name.trim().replace(/^topic:/i, '');
  const isShared = asked.toLowerCase().startsWith(OWNERS);
  const slug = isShared ? asked.slice(OWNERS.length) : asked;
  const files = [
    ...(isShared ? [] : [topicFile(paths.topicsDir, slug)]),
    ...(paths.shared ? [topicFile(paths.shared.topicsDir, slug)] : []),
  ];
  const file = files.find((f) => existsSync(f));
  return file ? readFileSync(file, 'utf8') : null;
}

/** Give an account its starting files. Owners' older ones were seeded by `initMemory`. */
export async function ensureAccountMemory(config: SunnyConfig, account: Account): Promise<void> {
  const paths = memoryPaths(config, { kind: 'account', account });
  const missing = [paths.USER!, paths.SUNNY, paths.INDEX].filter((f) => !existsSync(f));
  if (missing.length === 0) return;
  mkdirSync(paths.topicsDir, { recursive: true });
  for (const file of missing) mkdirSync(dirname(file), { recursive: true });
  seedIfAbsent(
    paths.USER!,
    renderTemplate(readSeedFile('memory', 'USER.md'), { name: accountName(account) }),
  );
  seedIfAbsent(paths.SUNNY, readSeedFile('memory', 'SUNNY.md'));
  seedIfAbsent(paths.INDEX, readSeedFile('memory', 'INDEX.md'));
  await commitState(config.runtimeDir, 'memory: start an account', ['memory/']);
}

/**
 * Cold-start seeding (R11) + the `state` git repo (runtime-home). Initialize (or
 * clone) `~/.sunny/state/` FIRST so a fresh host with a configured private remote
 * gets its existing memory back before we seed; then seed starter core files if
 * absent and commit them. Memory now lives under `state/memory/`; skills/ and media/
 * are independent siblings initialized elsewhere.
 */
export async function initMemory(config: SunnyConfig): Promise<void> {
  await initStateRepo(config);

  const owner = accountsOf(config).byId(OWNER_ACCOUNT_ID);
  if (owner) await ensureAccountMemory(config, owner);
  await commitState(config.runtimeDir, 'memory: seed core', ['memory/']);
}

// --- Serialized writer (agent-memory R7 / D-MG / task 3.8) -----------------
// All memory-file mutations funnel through one promise chain so concurrent
// turns / jobs cannot corrupt the markdown. Reads snapshot at run start.
let writeChain: Promise<unknown> = Promise.resolve();

function serialize<T>(fn: () => T | Promise<T>): Promise<T> {
  const next = writeChain.then(fn, fn);
  // Keep the chain alive regardless of individual outcomes.
  writeChain = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

/** Erase what Sunny remembers for an account. Earlier versions stay in the state repo's history. */
export const eraseAccountMemory = (config: SunnyConfig, accountId: string) =>
  eraseDir(config, accountMemoryDir(config.runtimeDir, accountId));

export const eraseFamilyMemory = (config: SunnyConfig, familyId: string) =>
  eraseDir(config, familyMemoryDir(config.runtimeDir, familyId));

function eraseDir(config: SunnyConfig, dir: string): Promise<void> {
  return serialize(async () => {
    if (!existsSync(dir)) return;
    rmSync(dir, { recursive: true, force: true });
    await commitState(config.runtimeDir, 'memory: erase', ['memory/']);
  });
}

export type WriteAction = 'add' | 'replace' | 'remove';

export interface MemoryWriteInput {
  /** 'USER' | 'SUNNY' | 'INDEX', 'topic:<name>', or for owners 'owners:<name>' / 'owners:INDEX'. */
  file: string;
  action: WriteAction;
  /** Text to add, the full replacement body, or (with target) the new text. */
  content?: string;
  /** For replace/remove: the existing substring to replace or remove. */
  target?: string;
}

export class MemoryOverflowError extends Error {
  constructor(
    public readonly file: string,
    public readonly size: number,
    public readonly cap: number,
  ) {
    super(
      `memory file ${file} would be ${size} chars, over its ${cap} cap. ` +
        `Consolidate it (merge, prune, or promote detail to a topic doc) and retry.`,
    );
    this.name = 'MemoryOverflowError';
  }
}

/**
 * Apply a memory write (add/replace/remove). No `read` action — the core is
 * already in context (D2). Capped core files error on overflow to force
 * consolidation; topic docs are unbounded.
 */
export function applyMemoryWrite(
  config: SunnyConfig,
  scope: Scope,
  input: MemoryWriteInput,
): Promise<string> {
  return serialize(async () => {
    const paths = memoryPaths(config, scope);
    const { filePath, cap, label, topic } = resolveTarget(paths, config, input.file);

    const current = readIfExists(filePath);
    const next = computeNext(current, input);

    if (cap !== null && next.length > cap) {
      throw new MemoryOverflowError(label, next.length, cap);
    }

    mkdirSync(join(filePath, '..'), { recursive: true });
    writeFileSync(filePath, next, { mode: 0o644 });
    // Topic-INDEX invariant (context-lifecycle): a topic write deterministically ensures an
    // INDEX routing line in the SAME serialized write, so an orphaned (undiscoverable) topic
    // doc is impossible. Best-effort on the stub itself — the topic write must never fail
    // for it. One commitState covers both files.
    let indexNote = '';
    if (topic) indexNote = ensureIndexLine(topic.index, config, topic.slug);
    // Capture the edit in the `state` repo's history (runtime-home). Best-effort:
    // never fails the write, even with no repo (committed on the periodic push).
    await commitState(config.runtimeDir, `memory: ${input.action} ${label}`, ['memory/']);
    return `ok: ${input.action} on ${label} (${next.length} chars)${indexNote}`;
  });
}

/** Whether INDEX already carries a routing line for a topic slug — a token-boundary match,
 *  so `work` never piggybacks on `network`. */
export function indexHasTopicLine(index: string, slug: string): boolean {
  const escaped = slug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^a-z0-9-])${escaped}([^a-z0-9-]|$)`, 'im').test(index);
}

/**
 * Ensure INDEX.md has a line for a topic (the write-path invariant). Appends a stub hook —
 * the dreaming job upgrades stubs into descriptive lines — unless a line already exists.
 * Best-effort on the INDEX cap: an INDEX at capacity skips the stub (with a warning in the
 * returned note) rather than failing the topic write. Runs INSIDE the serialized writer.
 */
function ensureIndexLine(indexFile: string, config: SunnyConfig, slug: string): string {
  const index = readIfExists(indexFile);
  if (indexHasTopicLine(index, slug)) return '';
  const sep = index === '' || index.endsWith('\n') ? '' : '\n';
  const stub = `- ${slug}: (stub — auto-added; describe this topic)\n`;
  const next = `${index}${sep}${stub}`;
  if (next.length > config.memory.indexMaxChars) {
    return `; WARNING: INDEX.md is at its cap, so no INDEX line was added for "${slug}" — consolidate INDEX and add one`;
  }
  writeFileSync(indexFile, next, { mode: 0o644 });
  return `; INDEX line added for "${slug}"`;
}

function computeNext(current: string, input: MemoryWriteInput): string {
  switch (input.action) {
    case 'add': {
      const add = (input.content ?? '').trim();
      if (!add) throw new Error('add requires content');
      const sep = current === '' || current.endsWith('\n') ? '' : '\n';
      return `${current}${sep}${add}\n`;
    }
    case 'replace': {
      if (input.target) {
        if (!current.includes(input.target)) {
          throw new Error('replace target not found in file');
        }
        // Insert the replacement LITERALLY: a function replacer bypasses
        // String.replace's `$`-pattern interpretation ($$, $&, $`, $', $n), so
        // model-supplied content containing those sequences is written verbatim
        // instead of splicing/duplicating file content.
        const content = input.content ?? '';
        return current.replace(input.target, () => content);
      }
      // No target → full-file replace (the consolidation primitive).
      return `${(input.content ?? '').trimEnd()}\n`;
    }
    case 'remove': {
      const target = input.target ?? input.content;
      if (!target) throw new Error('remove requires target or content');
      if (!current.includes(target)) throw new Error('remove target not found in file');
      return current.replace(target, '');
    }
  }
}

interface Target {
  filePath: string;
  cap: number | null;
  label: string;
  /** For a topic doc: the INDEX that must list it. */
  topic?: { index: string; slug: string };
}

function resolveTarget(paths: MemoryPaths, config: SunnyConfig, file: string): Target {
  const { userMaxChars, sunnyMaxChars, indexMaxChars } = config.memory;
  const named = /^(topic|owners|people):(.*)$/is.exec(file.trim());
  const kind = named?.[1]?.toLowerCase();
  const name = named?.[2]?.trim() ?? '';
  if (kind === 'owners') {
    if (!paths.shared) throw new Error(`there is no '${file}' here (use topic:<name>)`);
    if (name.toUpperCase() === 'INDEX')
      return { filePath: paths.shared.INDEX, cap: indexMaxChars, label: 'owners/INDEX.md' };
    const slug = sanitizeTopic(name);
    return {
      filePath: topicFile(paths.shared.topicsDir, slug),
      cap: null,
      label: `owners/topics/${slug}.md`,
      topic: { index: paths.shared.INDEX, slug },
    };
  }
  if (kind === 'topic') {
    const slug = sanitizeTopic(name);
    return {
      filePath: topicFile(paths.topicsDir, slug),
      cap: null,
      label: `topics/${slug}.md`,
      topic: { index: paths.INDEX, slug },
    };
  }
  if (kind === 'people')
    throw new Error(
      `other people's profiles are theirs alone. Put what this person told you about someone in ` +
        `USER or a topic`,
    );
  switch (file.trim().toUpperCase()) {
    case 'USER':
      if (!paths.USER) throw new Error('a group chat has no USER file; tell them one to one');
      return { filePath: paths.USER, cap: userMaxChars, label: 'USER.md' };
    case 'SUNNY':
      return { filePath: paths.SUNNY, cap: sunnyMaxChars, label: 'SUNNY.md' };
    case 'INDEX':
      return { filePath: paths.INDEX, cap: indexMaxChars, label: 'INDEX.md' };
    default:
      throw new Error(`unknown memory file '${file}' (use USER, SUNNY, INDEX, or topic:<name>)`);
  }
}

// --- helpers ---------------------------------------------------------------

function readIfExists(path: string): string {
  return existsSync(path) ? readFileSync(path, 'utf8') : '';
}

function seedIfAbsent(path: string, content: string): void {
  if (!existsSync(path)) writeFileSync(path, content, { mode: 0o644 });
}
