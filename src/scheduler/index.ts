import { CronExpressionParser } from 'cron-parser';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { and, eq, inArray, isNull, lte, sql } from 'drizzle-orm';
import type { ScheduledJobInput } from '../../workflows/scheduledJob.js';
import {
  accountName,
  accountsOf,
  accountSlug,
  NoAccountError,
  OWNER_ACCOUNT_ID,
  type Account,
} from '../accounts/directory.js';
import { accountOfThread, appThreadId } from '../accounts/threads.js';
import { builtinSchedulesDir } from '../agentDir.js';
import { canonicalAudienceRef, parseAudienceRef, scheduleAudience } from '../agent/audience.js';
import { stateDir, type SunnyConfig } from '../config/index.js';
import { AuthStore } from '../dashboard/auth/store.js';
import type { Db } from '../db/client.js';
import { schedules, scheduleRuns, type ScheduleRow } from '../db/schema.js';
import { logger } from '../logger.js';
import { sanitizeSlug } from '../slug.js';
import { parseSkill } from '../skills/index.js';
import type { CodeJobRunner } from './codeJobs.js';
import { commitState } from '../state/index.js';

const log = logger('scheduler');

/** How often the ticker checks for due schedules. */
const TICK_MS = 60_000;
/** Max dispatched per tick of each kind, file schedules and reminders (rate guard; D-SC6). When more
 *  are due, people take turns, so nobody's hold up anyone else's. */
const MAX_PER_TICK = 10;
/** A member's schedules and reminders together, and how often one may repeat. Owners have no limit. */
const MEMBER_MAX_SCHEDULES = 30;
const MEMBER_MIN_GAP_MS = 15 * 60_000;
/** A leap day is at most 8 years away. Anything further never comes (cron-parser makes a date up). */
const NEVER_MS = 9 * 366 * 86_400_000;

export type ScheduleKind = 'once' | 'interval' | 'cron';

export interface CreateScheduleInput {
  kind: ScheduleKind;
  /** once: ISO timestamp · interval: duration (e.g. '30m','2h','1d') · cron: 5-field expr */
  spec: string;
  prompt: string;
  threadId: string;
  /** Whose schedule this is: the run acts for them, with their data, whoever hears about it. */
  accountId: string;
  timezone: string;
  label?: string;
  /** Explicit audience (run-audiences #4; D-VL5/10), e.g. `person:Kate` or `nobody` — the run
   *  is for that party regardless of the creating thread. Null/omitted → the creating thread. */
  audience?: string;
  /** The grants the fired run is endowed ({ audience, authority }; D-RA5) — validated as a
   *  subset of the creator's authority at the tool layer. Omitted → the memory default. */
  authority?: string[];
}

/** Parse a duration like '45s', '30m', '2h', '1d' into milliseconds. */
export function parseDuration(spec: string): number {
  const m = /^(\d+)\s*(s|m|h|d)$/.exec(spec.trim());
  if (!m) throw new Error(`invalid interval '${spec}' (use e.g. 30m, 2h, 1d)`);
  const n = Number(m[1]);
  const unit = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as 's' | 'm' | 'h' | 'd'];
  return n * unit;
}

/** Next fire time for a schedule, or null if a one-shot has no future occurrence. */
export function computeNextRun(
  kind: ScheduleKind,
  spec: string,
  from: Date,
  timezone: string,
): Date | null {
  switch (kind) {
    case 'once': {
      const at = new Date(spec);
      if (Number.isNaN(at.getTime())) throw new Error(`invalid timestamp '${spec}'`);
      return at;
    }
    case 'interval':
      return new Date(from.getTime() + parseDuration(spec));
    case 'cron':
      return CronExpressionParser.parse(spec, { currentDate: from, tz: timezone }).next().toDate();
  }
}

/** Throws for a cron that is no use: one that never comes, or for a member one that comes too often. */
function checkCron(cron: string, { role, timezone }: Account): void {
  if (!cron.trim()) throw new Error('say when, as a 5-field cron expression');
  const now = Date.now();
  const times = CronExpressionParser.parse(cron, { currentDate: new Date(now), tz: timezone });
  let last = times.next().getTime();
  if (last - now > NEVER_MS) throw new Error(`'${cron}' is a date that never comes`);
  if (role === 'owner') return;
  // Every gap there can be between the minutes of an hour shows up within one hour's worth.
  for (let i = 0; i < 60 && last - now < NEVER_MS; i++) {
    const next = times.next().getTime();
    if (next - last < MEMBER_MIN_GAP_MS)
      throw new Error('a schedule can repeat every 15 minutes at most');
    last = next;
  }
}

/** Why this account can't schedule anything more, or null if it can. */
export async function scheduleLimit(
  db: Db,
  config: SunnyConfig,
  files: Pick<FileScheduleRegistry, 'list'>,
  accountId: string,
): Promise<string | null> {
  if (accountsOf(config).byId(accountId)?.role === 'owner') return null;
  const standing = files.list(accountId).filter((s) => s.fileClass === 'standing');
  const count = standing.length + (await listSchedules(db, accountId)).length;
  return count < MEMBER_MAX_SCHEDULES
    ? null
    : `they already have ${count} schedules and reminders, the most they can. Cancel one first`;
}

/** Everyone's first, then everyone's second, and so on, each person's longest due first. */
function takingTurns<T extends { accountId: string | null; due: Date }>(items: T[]): T[] {
  const taken = new Map<string | null, number>();
  return items
    .sort((a, b) => a.due.getTime() - b.due.getTime())
    .map((item) => {
      const turn = taken.get(item.accountId) ?? 0;
      taken.set(item.accountId, turn + 1);
      return { item, turn };
    })
    .sort((a, b) => a.turn - b.turn)
    .map(({ item }) => item);
}

export async function createSchedule(db: Db, input: CreateScheduleInput): Promise<ScheduleRow> {
  const nextRunAt = computeNextRun(input.kind, input.spec, new Date(), input.timezone);
  const [row] = await db
    .insert(schedules)
    .values({
      kind: input.kind,
      spec: input.spec,
      prompt: input.prompt,
      threadId: input.threadId,
      accountId: input.accountId,
      timezone: input.timezone,
      label: input.label ?? null,
      audience: input.audience ?? null,
      authority: input.authority ?? null,
      nextRunAt,
      active: true,
    })
    .returning();
  if (!row) throw new Error('failed to create schedule');
  log.info('schedule created', { id: row.id, kind: row.kind, spec: row.spec, nextRunAt });
  return row;
}

/** One account's active reminders. */
export async function listSchedules(db: Db, accountId: string): Promise<ScheduleRow[]> {
  return db
    .select()
    .from(schedules)
    .where(and(eq(schedules.active, true), eq(schedules.accountId, accountId)));
}

/** Everyone's, for the host's dashboard. */
export async function listAllSchedules(db: Db): Promise<ScheduleRow[]> {
  return db.select().from(schedules).where(eq(schedules.active, true));
}

export async function deleteSchedule(db: Db, accountId: string, id: string): Promise<boolean> {
  const res = await db
    .delete(schedules)
    .where(and(eq(schedules.id, id), eq(schedules.accountId, accountId)))
    .returning();
  return res.length > 0;
}

// --- File-defined schedules (portability D5/D14) -----------------------------
// Two classes of schedule live as markdown FILES, not rows:
//   builtin  — `agent/builtin/schedules/<name>.md` (app repo; developer-owned; a code
//              deploy is the update channel)
//   standing — `~/.sunny/state/schedules/<account>/<name>.md`, or directly in `schedules/` for
//              ones from before accounts (state repo; the durable recurring intents that are
//              part of the agent's IDENTITY — synced and restored like memory and skills)
// Every one names its account (`account:`), and one that doesn't is refused. A builtin may say
// `each: account` instead, to run once for everyone.
// Both are cron-only with a no-backfill policy, so due-ness is clock-derivable and no
// execution state needs persisting (run history still lands in `schedule_runs` under a
// deterministic id). The `schedules` TABLE holds only one-shot reminders — consumable
// event state. Frontmatter carries the definition; the body is the run prompt.
// Timezone is the account's; `audience` is a REFERENCE (`person:<name>`) resolved at fire time
// among the people that account can reach.

export type FileScheduleClass = 'builtin' | 'standing';

/** A file-defined schedule definition parsed from its markdown (pre-resolution).
 *  Addressing is the `audience` REFERENCE alone (unified-voice-layer D-VL5):
 *  `person:<name>` (reports to that person's conversation loop), `nobody`
 *  (record-only — the silent pipeline/maintenance case; `household` accepted as the
 *  legacy spelling), or absent → the owner. The legacy `outputTarget: user|silent`
 *  frontmatter is migrated at load. */
export interface FileScheduleDef {
  /** Filename stem — the schedule's stable name (also its run-history key via
   *  {@link fileScheduleId}). */
  name: string;
  /** Whose it is. Missing only on a builtin with `each`, and on files from before accounts. */
  account?: string;
  /** Builtin only: one run per account. */
  each?: boolean;
  cron: string;
  prompt: string;
  audience?: string;
  authority?: string[];
  /** Builtin only: the code job (./codeJobs.ts) to run instead of a model. The body then only
   *  describes it. */
  run?: string;
}

/** Fixed namespace for deterministic file-schedule ids (RFC 4122 v5). */
const FILE_SCHEDULE_NAMESPACE = 'b7fb0cbe-93c8-4f31-a3f5-0d1a1c1f5c4d';

/** Deterministic UUIDv5 for a file schedule: `schedule_runs.schedule_id` is a plain
 *  (unconstrained) uuid column, so file-schedule run history records under a stable
 *  per-(class, name) id — same across machines and restarts, no schema migration, and
 *  no practical collision with the `defaultRandom()` v4 ids of reminder rows. */
export function fileScheduleId(cls: FileScheduleClass, name: string): string {
  return stableUuid(`${cls}:${name}`);
}

/** The same UUID every time for the same key. */
export function stableUuid(key: string): string {
  const ns = FILE_SCHEDULE_NAMESPACE.replace(/-/g, '');
  const nsBytes = Buffer.from(ns, 'hex');
  const hash = createHash('sha1').update(nsBytes).update(key, 'utf8').digest();
  hash[6] = (hash[6]! & 0x0f) | 0x50; // version 5
  hash[8] = (hash[8]! & 0x3f) | 0x80; // RFC 4122 variant
  const hex = hash.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Where agent/owner-authored standing schedules live: inside the STATE repo, so they
 *  sync/restore with memory and credentials (portability D14). */
export function standingSchedulesDir(runtimeDir: string): string {
  return join(stateDir(runtimeDir), 'schedules');
}

/** Validate + canonicalize an audience REFERENCE via the ONE shared parser
 *  (`canonicalAudienceRef` in audience.ts); throws with the schedule's name on an
 *  unrecognized ref. */
function requireAudienceRef(name: string, audience: string): string {
  const canonical = canonicalAudienceRef(audience);
  if (!canonical) {
    throw new Error(
      `schedule file ${name}: invalid audience '${audience}' — use person:<name>, nobody, ` +
        `or omit for its own account`,
    );
  }
  return canonical;
}

/** The frontmatter block of a raw schedule file (between the opening `---` pair), so
 *  legacy-vocabulary detection never matches lines in the PROMPT BODY — a body line
 *  starting "outputTarget:" must not re-trigger the migration rewrite on every boot. */
function frontmatterBlock(raw: string): string {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw);
  return m?.[1] ?? '';
}

/** Whether a schedule file still carries retired frontmatter vocabulary
 *  (unified-voice-layer D-VL5/D-VL10) — the loader rewrites such files once. */
function hasLegacyFrontmatter(raw: string): boolean {
  const fm = frontmatterBlock(raw);
  return /^outputTarget\s*:/im.test(fm) || /^audience\s*:\s*household\s*$/im.test(fm);
}

/** Parse one schedule file (frontmatter + prompt body). Throws on an invalid
 *  definition — a broken builtin is a code bug and a broken standing file is a bad
 *  write, both surfaced to the caller, never silently skipped. A legacy
 *  `outputTarget:` key (retired, D-VL5) is mapped to the audience it implied —
 *  `silent` → `nobody`, `user` → absent (owner). When an explicit audience is ALSO
 *  present (every pre-collapse compose wrote `outputTarget:` unconditionally, so
 *  legacy files with an audience always have both keys), the audience wins — the
 *  same precedence the old runtime applied at fire time — and the legacy key is
 *  simply dropped by the rewrite. */
export function parseScheduleFile(name: string, raw: string): FileScheduleDef {
  const { frontmatter, body } = parseSkill(raw);
  const cron = frontmatter.cron;
  if (!cron) throw new Error(`schedule file ${name}: missing frontmatter cron`);
  CronExpressionParser.parse(cron); // validate the expression at load time
  if (!body.trim()) throw new Error(`schedule file ${name}: empty prompt body`);
  let audience = frontmatter.audience || undefined;
  const legacy = frontmatter.outputtarget;
  if (legacy !== undefined && !audience) {
    if (legacy !== 'user' && legacy !== 'silent') {
      throw new Error(`schedule file ${name}: invalid legacy outputTarget '${legacy}'`);
    }
    audience = legacy === 'silent' ? 'nobody' : undefined;
  }
  if (audience) audience = requireAudienceRef(name, audience);
  const authority = frontmatter.authority
    ?.split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (frontmatter.run && (audience || authority?.length)) {
    throw new Error(`schedule file ${name}: a code job takes no audience or authority`);
  }
  if (frontmatter.each && frontmatter.each !== 'account')
    throw new Error(`schedule file ${name}: 'each' can only be 'account'`);
  return {
    name,
    account: frontmatter.account || undefined,
    each: frontmatter.each === 'account' || undefined,
    run: frontmatter.run || undefined,
    cron,
    prompt: body.trim(),
    audience,
    authority: authority && authority.length > 0 ? authority : undefined,
  };
}

/** Compose a standing-schedule file from a definition (parse round-trips). */
export function composeScheduleFile(def: FileScheduleDef): string {
  const lines = [
    '---',
    ...(def.account ? [`account: "${def.account}"`] : []),
    `cron: "${def.cron}"`,
  ];
  if (def.audience) lines.push(`audience: ${def.audience}`);
  if (def.authority && def.authority.length > 0)
    lines.push(`authority: ${def.authority.join(', ')}`);
  lines.push('---', def.prompt.trim(), '');
  return lines.join('\n');
}

/** Load every schedule definition from one directory of `<name>.md` files. */
export function loadScheduleDir(dir: string): FileScheduleDef[] {
  if (!existsSync(dir)) return [];
  const defs: FileScheduleDef[] = [];
  for (const entry of readdirSync(dir).sort()) {
    if (!entry.endsWith('.md')) continue;
    defs.push(parseScheduleFile(entry.slice(0, -3), readFileSync(join(dir, entry), 'utf8')));
  }
  return defs;
}

/** Load the builtin (repo-shipped) schedule definitions. */
export function loadBuiltinSchedules(): FileScheduleDef[] {
  const defs = loadScheduleDir(builtinSchedulesDir());
  for (const d of defs)
    if (!d.account === !d.each)
      throw new Error(
        `builtin schedule ${d.name}: needs either 'account: <id>' or 'each: account'`,
      );
  return defs;
}

/** A file schedule resolved against this machine: a `ScheduleRow`-shaped object (deterministic id,
 *  timezone filled in) so the existing dispatch/audience path treats it like a persisted one. */
export type FileSchedule = ScheduleRow & {
  fileClass: FileScheduleClass;
  accountId: string;
  run?: string;
};

/** Input for creating a standing schedule (the scheduling tools' file path). */
export interface CreateStandingInput {
  accountId: string;
  name: string;
  cron: string;
  prompt: string;
  /** `person:<name>` | `nobody` | absent (its own account) — see {@link FileScheduleDef}. */
  audience?: string;
  authority?: string[];
}

interface Loaded {
  def: FileScheduleDef;
  cls: FileScheduleClass;
  /** Standing: the path inside `state/schedules/`, without `.md`. Also what its id is made from. */
  file: string;
}

/**
 * The live registry of file-defined schedules (portability D5/D14). Builtins are
 * static for the process lifetime (a code deploy changes them); standing schedules
 * are MUTABLE at runtime — the scheduling tools create/delete their files (with
 * commit-on-write to the state repo), so a new one is live without a restart. Accounts are looked
 * up on every `list()`: someone who just signed up is included, and someone who left is not.
 */
export class FileScheduleRegistry {
  private loaded: Loaded[] = [];

  constructor(private readonly config: SunnyConfig) {}

  /** Load builtins (throw on error — code bug) + standing files (warn-and-skip on a
   *  malformed file — agent-authored data must not take the boot down). */
  static load(config: SunnyConfig): FileScheduleRegistry {
    const reg = new FileScheduleRegistry(config);
    reg.loaded = loadBuiltinSchedules().map((def) => ({ def, cls: 'builtin', file: def.name }));
    for (const { file, path } of standingFiles(config.runtimeDir)) {
      try {
        const def = parseScheduleFile(basename(file), readFileSync(path, 'utf8'));
        if (def.each) throw new Error("only a builtin can use 'each'");
        if (def.run) throw new Error('only a builtin schedule can run code');
        const dir = dirname(file);
        if (!def.account || (dir !== '.' && dir !== accountSlug(def.account))) {
          log.error('=== SCHEDULE REFUSED === it does not say whose it is, so it will not run', {
            file,
            account: def.account,
          });
          continue;
        }
        reg.loaded.push({ def, cls: 'standing', file });
      } catch (err) {
        log.warn('skipping malformed standing schedule file', { file, err: String(err) });
      }
    }
    return reg;
  }

  private resolve({ def, cls, file }: Loaded): FileSchedule[] {
    const directory = accountsOf(this.config);
    const accounts = def.each ? directory.all() : [directory.byId(def.account)];
    return accounts.flatMap((account) => {
      if (!account) return [];
      const { id: accountId, timezone } = account;
      const now = new Date();
      // Devon's run of a per-account builtin keeps the id its history is under.
      const key = def.each && accountId !== OWNER_ACCOUNT_ID ? `${file}:${accountId}` : file;
      return {
        fileClass: cls,
        id: fileScheduleId(cls, key),
        kind: 'cron',
        spec: def.cron,
        prompt: def.prompt,
        threadId: appThreadId(accountId),
        accountId,
        audience: def.audience ?? `person:${accountId}`,
        authority: def.authority ?? null,
        run: def.run,
        timezone,
        label: def.name,
        nextRunAt: computeNextRun('cron', def.cron, now, timezone),
        active: true,
        lastRunAt: null,
        createdAt: now,
      };
    });
  }

  /** Everyone's, or one account's. */
  list(accountId?: string): FileSchedule[] {
    return this.loaded
      .flatMap((l) => this.resolve(l))
      .filter((s) => accountId === undefined || s.accountId === accountId)
      .sort((a, b) => (a.label ?? '').localeCompare(b.label ?? ''));
  }

  get(id: string): FileSchedule | undefined {
    return this.list().find((s) => s.id === id);
  }

  /** Create a standing schedule: write its file into the state repo (commit-on-write)
   *  and register it live. Names are per account, so nobody learns what another has. */
  async createStanding(input: CreateStandingInput): Promise<FileSchedule> {
    const account = accountsOf(this.config).byId(input.accountId);
    if (!account) throw new NoAccountError(`schedule "${input.name}"`);
    const name = sanitizeSlug(input.name, 'schedule name');
    const taken = this.list(account.id).find((s) => s.label === name);
    if (taken)
      throw new Error(
        `a ${taken.fileClass} schedule named "${name}" already exists — pick another label`,
      );
    checkCron(input.cron, account); // before writing anything
    const def: FileScheduleDef = {
      name,
      account: account.id,
      cron: input.cron,
      prompt: input.prompt,
      audience: input.audience ? requireAudienceRef(name, input.audience) : undefined,
      authority: input.authority,
    };
    const file = join(accountSlug(account.id), name);
    const path = join(standingSchedulesDir(this.config.runtimeDir), `${file}.md`);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, composeScheduleFile(def), { mode: 0o644 });
    await commitState(this.config.runtimeDir, `schedule: create standing ${name}`, ['schedules/']);
    const loaded: Loaded = { def, cls: 'standing', file };
    this.loaded.push(loaded);
    log.info('standing schedule created', { account: account.id, name, cron: input.cron });
    return this.resolve(loaded)[0]!;
  }

  /** Delete one of this account's standing schedules by id or name: remove the file (committed)
   *  and drop it from the live view. Returns the removed schedule, or null if not found. Builtins
   *  are not deletable here — they change by code deploy. */
  async deleteStanding(accountId: string, idOrName: string): Promise<FileSchedule | null> {
    for (const loaded of this.loaded) {
      if (loaded.cls !== 'standing' || loaded.def.account !== accountId) continue;
      const item = this.resolve(loaded)[0];
      if (!item || (item.id !== idOrName && item.label !== idOrName)) continue;
      const { runtimeDir } = this.config;
      rmSync(join(standingSchedulesDir(runtimeDir), `${loaded.file}.md`), { force: true });
      await commitState(runtimeDir, `schedule: delete standing ${item.label}`, ['schedules/']);
      this.loaded = this.loaded.filter((l) => l !== loaded);
      log.info('standing schedule deleted', { account: accountId, name: item.label });
      return item;
    }
    return null;
  }

  /** The ids this account's runs are recorded under, whether or not the account still exists. */
  idsOf(accountId: string): string[] {
    return this.loaded.flatMap(({ def, cls, file }) =>
      def.each
        ? [fileScheduleId(cls, `${file}:${accountId}`)]
        : def.account === accountId
          ? [fileScheduleId(cls, file)]
          : [],
    );
  }

  /** Remove everything scheduled for an account. Its id need not resolve anymore. */
  async eraseAccount(accountId: string): Promise<void> {
    const { runtimeDir } = this.config;
    const dir = join(standingSchedulesDir(runtimeDir), accountSlug(accountId));
    const gone = (l: Loaded) => l.cls === 'standing' && l.def.account === accountId;
    const there = existsSync(dir);
    rmSync(dir, { recursive: true, force: true });
    for (const { file } of this.loaded.filter(gone))
      rmSync(join(standingSchedulesDir(runtimeDir), `${file}.md`), { force: true });
    this.loaded = this.loaded.filter((l) => !gone(l));
    if (there) await commitState(runtimeDir, 'schedule: erase an account', ['schedules/']);
  }
}

/** Every standing file: directly in `schedules/` (older ones) and in each account's directory. */
function standingFiles(runtimeDir: string): { file: string; path: string }[] {
  const root = standingSchedulesDir(runtimeDir);
  if (!existsSync(root)) return [];
  const entries = readdirSync(root, { withFileTypes: true });
  const inDir = (dir: string) => readdirSync(join(root, dir)).map((f) => join(dir, f));
  return entries
    .flatMap((e) => (e.isDirectory() && !e.name.startsWith('.') ? inDir(e.name) : [e.name]))
    .filter((f) => f.endsWith('.md'))
    .sort()
    .map((f) => ({ file: f.slice(0, -3), path: join(root, f) }));
}

/**
 * Once, at the first start with accounts: give every schedule from before them an account, so each
 * keeps running. That is the person it reports to, else whoever's conversation it was made in, else
 * Devon, as whom it has run until now. Afterwards nothing is adopted: a schedule with no account is
 * refused.
 */
export async function assignScheduleAccounts(db: Db, config: SunnyConfig): Promise<void> {
  const dir = standingSchedulesDir(config.runtimeDir);
  const done = join(dir, '.accounts-assigned');
  if (existsSync(done)) return;
  const directory = accountsOf(config);
  if (!directory.byId(OWNER_ACCOUNT_ID)) return; // not set up yet; try again next start
  const person = async (audience: string | null | undefined): Promise<string | undefined> => {
    const ref = audience ? parseAudienceRef(audience) : null;
    if (ref?.kind !== 'agent') return undefined;
    return ref.mailbox.by === 'person'
      ? directory.resolveFrom(OWNER_ACCOUNT_ID, ref.mailbox.person)?.id
      : (await accountOfThread(db, config, ref.mailbox.threadId))?.id;
  };
  for (const { file, path } of standingFiles(config.runtimeDir)) {
    try {
      const raw = readFileSync(path, 'utf8');
      const def = parseScheduleFile(basename(file), raw);
      const account = def.account ?? (await person(def.audience)) ?? OWNER_ACCOUNT_ID;
      const named = hasLegacyFrontmatter(raw)
        ? composeScheduleFile({ ...def, account })
        : def.account
          ? raw
          : raw.replace(/^---\r?\n/, (open) => `${open}account: "${account}"\n`);
      if (named !== raw) writeFileSync(path, named, { mode: 0o644 });
      log.info('schedule assigned', { file, account });
    } catch (err) {
      // It doesn't run today either.
      log.warn('could not assign a malformed schedule file', { file, err: String(err) });
    }
  }
  const rows = await db.select().from(schedules).where(isNull(schedules.accountId));
  for (const row of rows) {
    const accountId =
      (await person(row.audience)) ??
      (await accountOfThread(db, config, row.threadId))?.id ??
      OWNER_ACCOUNT_ID;
    await db.update(schedules).set({ accountId }).where(eq(schedules.id, row.id));
    log.info('schedule assigned', { id: row.id, label: row.label, account: accountId });
  }
  mkdirSync(dir, { recursive: true });
  writeFileSync(done, `${new Date().toISOString()}\n`);
  await commitState(config.runtimeDir, 'schedules: name the account of each', ['schedules/']);
}

/** What a firing schedule runs as. Throws for one whose account is missing or gone. */
export function scheduledJobInput(
  config: SunnyConfig,
  schedule: ScheduleRow,
  runId: string,
): ScheduledJobInput {
  const account = accountsOf(config).byId(schedule.accountId);
  if (!account) throw new NoAccountError(`schedule "${schedule.label ?? schedule.id}"`);
  return {
    scheduleId: schedule.id,
    runId,
    accountId: account.id,
    prompt: schedule.prompt,
    ownerName: accountName(account),
    audience: scheduleAudience(schedule),
    // Attribution for the run's reports (`<label> (scheduled): …`, voice-layer D-VL2).
    label: schedule.label ?? undefined,
    // The grants the run is endowed ({ audience, authority }); null → the memory default.
    authority: schedule.authority ?? undefined,
  };
}

/** Retire rows the old insert-once seeders left in the `schedules` table (the
 *  dreaming/nightly-consolidation seeds) — those jobs are builtin file-defined now,
 *  and a leftover row would double-fire them. */
export async function removeLegacySeededSchedules(db: Db): Promise<void> {
  const legacy = await db
    .delete(schedules)
    .where(inArray(schedules.label, ['dreaming', 'nightly-consolidation']))
    .returning({ id: schedules.id, label: schedules.label });
  if (legacy.length > 0) {
    log.info('removed legacy seeded schedule rows (now builtin file-defined)', {
      labels: legacy.map((l) => l.label),
    });
  }
}

/**
 * One-time migration (portability D14): recurring cron ROWS become standing FILES —
 * they were always identity, not event state. Row fields map 1:1 onto frontmatter;
 * the row is deleted only after its file is committed. Active `interval` rows (none
 * have ever existed in practice) are left firing from the DB with a warning to
 * re-create them as cron. Idempotent: migrated rows are gone on the next boot.
 */
export async function migrateCronRowsToStanding(
  db: Db,
  registry: FileScheduleRegistry,
): Promise<void> {
  const rows = await db.select().from(schedules).where(eq(schedules.active, true));
  for (const row of rows) {
    if (row.kind === 'interval') {
      log.warn(
        'legacy interval schedule row left in DB — recurring schedules are cron-based ' +
          'standing files now; re-create it as cron',
        { id: row.id, label: row.label },
      );
      continue;
    }
    if (row.kind !== 'cron') continue;
    let name = row.label ? sanitizeSlug(row.label, 'schedule name') : `job-${row.id.slice(0, 8)}`;
    try {
      if (!row.accountId) throw new NoAccountError(`schedule "${name}"`);
      await registry.createStanding({
        accountId: row.accountId,
        name,
        cron: row.spec,
        prompt: row.prompt,
        audience: row.audience ?? undefined,
        authority: row.authority ?? undefined,
      });
    } catch (err) {
      log.warn('could not migrate cron schedule row to a standing file', {
        id: row.id,
        label: row.label,
        err: String(err),
      });
      continue;
    }
    await db.delete(schedules).where(eq(schedules.id, row.id));
    log.info('migrated cron schedule row to a standing file', { name, id: row.id });
  }
}

export interface SchedulerDeps {
  db: Db;
  /** Dispatch a due schedule as a durable job; returns when the run is enqueued. */
  dispatch: (schedule: ScheduleRow, runId: string) => Promise<void>;
  /** File-defined schedules (builtin + standing, portability D5/D14) — read LIVE each
   *  tick so a standing schedule created mid-flight fires without a restart. Fired
   *  through the same dispatch; run history lands in `schedule_runs` under their
   *  deterministic ids. Due-state is in-memory (cron + no-backfill → a restart just
   *  fires forward). */
  files?: Pick<FileScheduleRegistry, 'list'>;
  /** Runs the builtin schedules that are code, not a model. */
  codeJobs?: Pick<CodeJobRunner, 'check'>;
}

/** Start the ~60s ticker. Fires due schedules, advances next-run, records history. */
export function startScheduler(deps: SchedulerDeps): void {
  const { db, dispatch } = deps;
  // In-memory next-fire times for file schedules (definitions live in files, not rows).
  // Seeded from each schedule's load-time nextRunAt the first time it is seen — a
  // schedule created mid-flight starts at its next cron occurrence, never immediately.
  const fileNext = new Map<string, Date | null>();

  // Reentrancy guard (SchedDouble): a slow tick (blocked on dispatch or DB) must not overlap with
  // the next interval fire — two overlapping ticks could both read the same row as due (the advance
  // UPDATE hasn't committed yet) and dispatch it twice → duplicate scheduled texts. One in-process
  // ticker, so a boolean fully closes it: a fire that lands while a tick is in flight is skipped
  // (the still-due rows are simply picked up by the next tick).
  let ticking = false;
  // Dashboard access-request housekeeping cadence (piggybacks on this ticker; the
  // sweep was previously dead code, so timed-out `pending` rows lingered forever
  // unless the requesting browser happened to poll them into `expired`). First sweep
  // one interval AFTER boot — the boot tick belongs to catching up due schedules,
  // and per-poll lazy expiry already covers the gap.
  const AUTH_SWEEP_MS = 10 * 60_000;
  let lastAuthSweep = Date.now();

  async function tick(): Promise<void> {
    if (ticking) return;
    ticking = true;
    try {
      const now = new Date();

      if (now.getTime() - lastAuthSweep >= AUTH_SWEEP_MS) {
        lastAuthSweep = now.getTime();
        try {
          await new AuthStore(db).expireStaleRequests();
        } catch (err) {
          log.warn('access-request sweep failed', { err: String(err) });
        }
      }

      // File-defined schedules first (they're few and system/identity-critical). Advance
      // the in-memory next BEFORE dispatch (same double-fire discipline as rows).
      const fileSchedules = deps.files?.list() ?? [];
      const liveIds = new Set(fileSchedules.map((f) => f.id));
      for (const id of fileNext.keys()) if (!liveIds.has(id)) fileNext.delete(id); // deleted mid-flight
      const waiting: (FileSchedule & { due: Date })[] = [];
      for (const b of fileSchedules) {
        if (b.run) {
          void deps.codeJobs?.check(b, now); // not awaited: a slow one must not hold up reminders
          continue;
        }
        if (!fileNext.has(b.id)) {
          fileNext.set(b.id, b.nextRunAt); // first sighting (boot or live create)
        }
        const next = fileNext.get(b.id);
        if (next && next <= now) waiting.push({ ...b, due: next });
      }
      for (const b of takingTurns(waiting).slice(0, MAX_PER_TICK)) {
        fileNext.set(b.id, computeNextRun('cron', b.spec, now, b.timezone));
        try {
          const [run] = await db
            .insert(scheduleRuns)
            .values({ scheduleId: b.id, status: 'running' })
            .returning();
          if (!run) continue;
          log.info('file schedule firing', { class: b.fileClass, name: b.label, runId: run.id });
          try {
            await dispatch(b, run.id);
          } catch (err) {
            log.error('file-schedule dispatch failed', { name: b.label, err: String(err) });
            await db
              .update(scheduleRuns)
              .set({ status: 'failed', error: String(err) })
              .where(eq(scheduleRuns.id, run.id));
          }
        } catch (err) {
          log.error('file-schedule tick failed', { name: b.label, err: String(err) });
        }
      }

      let due: ScheduleRow[];
      try {
        due = await db
          .select()
          .from(schedules)
          .where(and(eq(schedules.active, true), lte(schedules.nextRunAt, now)))
          // The same turns as above.
          .orderBy(
            sql`row_number() over (partition by ${schedules.accountId} order by ${schedules.nextRunAt})`,
            schedules.nextRunAt,
          )
          .limit(MAX_PER_TICK);
      } catch (err) {
        log.error('tick query failed', { err: String(err) });
        return;
      }

      for (const s of due) {
        // Per-schedule isolation (SchedCrash): the advance UPDATE + run INSERT + dispatch run
        // inside a try so a transient DB error on one schedule can't abort the rest of the tick —
        // and, since `tick` is invoked as `void tick()` with no process-level unhandledRejection
        // handler, can't reject an unobserved promise and crash the gateway. Log and continue.
        try {
          // Advance the schedule BEFORE dispatch so a slow/failed run can't double-fire.
          // Missed-fire policy: one-shots fire once then deactivate; recurring compute
          // the next occurrence forward from now (no backfill of missed occurrences).
          const next =
            s.kind === 'once'
              ? null
              : computeNextRun(s.kind as ScheduleKind, s.spec, now, s.timezone);
          await db
            .update(schedules)
            .set({ lastRunAt: now, nextRunAt: next, active: next !== null })
            .where(eq(schedules.id, s.id));

          const [run] = await db
            .insert(scheduleRuns)
            .values({ scheduleId: s.id, status: 'running' })
            .returning();
          if (!run) continue;

          log.info('schedule firing', { id: s.id, label: s.label, kind: s.kind, runId: run.id });
          try {
            await dispatch(s, run.id);
          } catch (err) {
            log.error('dispatch failed', { id: s.id, err: String(err) });
            await db
              .update(scheduleRuns)
              .set({ status: 'failed', error: String(err) })
              .where(eq(scheduleRuns.id, run.id));
          }
        } catch (err) {
          log.error('schedule tick failed', { id: s.id, err: String(err) });
        }
      }
    } finally {
      ticking = false;
    }
  }

  // Run once on start (catch up one-shots that came due during downtime), then tick.
  void tick();
  setInterval(() => void tick(), TICK_MS);
  log.info('scheduler started', {
    tickMs: TICK_MS,
    fileSchedules: (deps.files?.list() ?? []).map((b) => `${b.fileClass}:${b.label}`),
  });
}
