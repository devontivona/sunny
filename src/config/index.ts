import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import type { AccountDirectory } from '../accounts/directory.js';
import { readSeedFile } from '../agentDir.js';

/**
 * Non-secret configuration (D-PS5). Lives in `~/.sunny/config.json`, hand-editable.
 * Secrets are env-only (OPENROUTER_API_KEY, SENDBLUE_*) and never appear here.
 */
export const ConfigSchema = z.object({
  /** AI SDK model id (D-PS3). Provider-agnostic; Sonnet 5 is the default. */
  modelId: z.string().default('deepseek/deepseek-v4.1-flash-1214'),
  /** The cheap utility model: powers the interim-progress translator and the
   *  abnormal-turn-end backstop (src/agent/recovery.ts). Defaults to Haiku. */
  utilityModelId: z.string().default('deepseek/deepseek-v4.1-flash-1214'),
  /** Extended thinking for conversational turns: `adaptive` (default) or `off`. */
  thinking: z.enum(['adaptive', 'off']).default('adaptive'),
  /** Reasoning effort for agentic turns when thinking is on (D-PS3). */
  effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).default('high'),
  /** Reasoning effort for conversational (chat) turns when thinking is on. Scheduled and
   *  delegated work keeps `effort`. Lower = faster first token. */
  conversationEffort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).default('low'),
  /**
   * What happens to text the model writes BETWEEN tool calls on a conversational turn.
   * `direct` (default): every piece of text is sent as it is written, so what the model believes
   * it said is what the person received; the prompt, not the runtime, keeps it brief.
   * `narrated`: the previous design, kept as a switch-back. That text is a hidden working note
   * and a second model (the translator) relays occasional progress updates from it.
   */
  speechMode: z.enum(['direct', 'narrated']).default('direct'),
  /**
   * Interim-progress translator cadence (`speechMode: 'narrated'` only). On a multi-step turn a
   * cheap model relays short progress updates to the user: the first fires on the FIRST
   * non-terminal step (an immediate "on it…" beat), then every N steps after (steps 1, 1+N,
   * 1+2N, …). Silence is the translator's default — it declines when there's no
   * user-relevant news. The translator model is `recoveryModelId`.
   */
  translatorEveryNSteps: z.number().int().positive().default(3),
  /**
   * How relayed translator updates render in the model's HISTORY at read time (text mode):
   * `attributed` — as `[progress update relayed to <user>: "…"]` lines, so the model knows
   * what the user already heard and the final reply doesn't repeat it; `excluded` — stripped
   * entirely (the A/B arm). Rows always persist the updates as `data-translator` parts;
   * this toggle is read-time only, so flipping it needs no migration.
   */
  translatorHistory: z.enum(['attributed', 'excluded']).default('attributed'),
  /**
   * Watchdog for a hung conversational turn-run, in ms. A stalled Anthropic stream has no
   * client-side timeout (SSE keep-alive pings defeat undici's bodyTimeout), and the router
   * serializes turns per thread — so one hung run silently blocks the whole conversation
   * (observed 73+ min in evals, 2026-07-03). If a turn-run hasn't completed within this
   * budget the router abandons + cancels it, retires the inbound it was answering (never a
   * silent re-run — a fresh run re-answers from scratch and would re-send anything the hung
   * run already delivered, the PR #29 duplicate-reply class), and tells the user on-thread.
   * Since watchdog-activity this is the HARD CAP (runaway-but-active turns); true hangs
   * are caught earlier by `turnInactivityMs`. Generous by design.
   */
  turnWatchdogMs: z.number().int().positive().default(600_000),
  /**
   * Inactivity budget for the activity-aware watchdog (watchdog-activity): abandon a
   * turn-run only after this long with NO run-stream activity (model deltas, tool
   * results) — a true hang. `turnWatchdogMs` above is the HARD CAP on total runtime
   * for runaway-but-active turns. Default = the old flat budget, so hang detection
   * keeps its historical latency while healthy long turns run to the cap.
   */
  turnInactivityMs: z.number().int().positive().default(600_000),
  /** Devon's timezone (used by scheduling later). */
  timezone: z.string().default('America/New_York'),
  /** Owner identity allowlist — phone numbers / emails (messaging-gateway D-MG6, task 2.4). */
  owner: z
    .object({
      name: z.string().default('Devon'),
      identities: z.array(z.string()).default([]),
    })
    .default({ name: 'Devon', identities: [] }),
  /**
   * The other owners: equals of `owner`, with everything that gives (see src/accounts). People
   * who sign up in the app are members and are not listed here. Each entry has a display name and one or more stable identities
   * (phone/email), matched with the same normalization as `owner`. Shaped generally so a
   * future lower-trust `friend` tier is a data change, not a schema change. Identity here is
   * the channel-stable address — no cryptographic pairing yet (that lands in security-permissions).
   */
  family: z
    .array(
      z.object({
        name: z.string(),
        identities: z.array(z.string()).default([]),
      }),
    )
    .default([]),
  /** Whether to answer in authorized group chats (R1: answerable, owner-only actions). */
  allowGroups: z.boolean().default(true),
  /** Recent-window size for the conversation store (task 2.3). Legacy path: applies to
   *  threads with NO compaction row (context-lifecycle — deploy day changes nothing). */
  recentWindowSize: z.number().int().positive().default(30),
  /** Post-watermark verbatim-tail row cap for COMPACTED threads (context-lifecycle).
   *  Overflow falls off oldest-first (recall-reachable; folded in by the next dream). */
  compactedWindowMaxRows: z.number().int().positive().default(120),
  /** Prompt-cache stability: the history window's start advances in jumps of this many rows
   *  (clamped to a quarter of the active cap) instead of sliding one row per message, so the
   *  cached history prefix survives across turns. `1` restores the pure sliding window. */
  windowStepRows: z.number().int().positive().default(30),
  /** Verbatim-tail token target (chars/4 estimate) used by `dream digest` to SUGGEST a
   *  compaction boundary — a ceiling the dream cuts at-or-before, never hard truncation. */
  windowTailTokenTarget: z.number().int().positive().default(100_000),
  /** Dreaming-job knobs (context-lifecycle). */
  dream: z
    .object({
      /** Freshness margin: rows newer than this are excluded from digest AND refused as
       *  compaction boundaries (protects the `markTurnUndelivered` late-patch race and
       *  keeps the window-tail cache prefix stable). */
      marginMinutes: z.number().int().positive().default(30),
      /** Digest size cap; larger spans cover oldest-first with a partial covered-through. */
      digestMaxChars: z.number().int().positive().default(150_000),
      /** Per-thread compaction summary length cap (`dream compact` refuses over it). */
      summaryMaxChars: z.number().int().positive().default(6000),
    })
    .default({ marginMinutes: 30, digestMaxChars: 150_000, summaryMaxChars: 6000 }),
  /** Caps for the always-on core memory files (agent-memory D2). */
  memory: z
    .object({
      userMaxChars: z.number().int().positive().default(8000),
      sunnyMaxChars: z.number().int().positive().default(6000),
      indexMaxChars: z.number().int().positive().default(16_000),
    })
    .default({ userMaxChars: 8000, sunnyMaxChars: 6000, indexMaxChars: 16_000 }),
  /** Durable `state` repository (runtime-home). Names the owner-controlled PRIVATE
   *  remote that backs `~/.sunny/state/` (memory + credentials + schedules + mcp.json —
   *  the code-written record; agent-authored artifacts live in `data/`). Mirrors how
   *  `skills.repo` bootstraps the skills clone: on a fresh host the state dir is cloned
   *  from here; otherwise it's pushed to here on the periodic sync cadence. Optional —
   *  with no remote, state is still committed locally (history, no offsite backup). */
  state: z
    .object({
      /** PRIVATE state remote (owner/repo or URL). Never public — it carries memory
       *  and `op://` references (no secret values, but still owner-private). */
      repo: z.string().optional(),
    })
    .default({}),
  /** The `data` repository (runtime-home-data-split): agent-authored durable artifacts —
   *  sites, projects, structured working state skills keep across runs. Persisted by a
   *  periodic sweep commit (the agent never runs git there). Optional remote — with none
   *  the repo exists locally and pushing is a no-op. */
  data: z
    .object({
      /** PRIVATE data remote (owner/repo or URL), e.g. a `sunny-data` sibling of the
       *  state remote. Owner-private: it carries whatever the agent builds. */
      repo: z.string().optional(),
    })
    .default({}),
  /** Scratch-space GC (runtime-home-data-split): top-level `~/.sunny/scratch/` entries
   *  older than this many days (mtime; directories age by their newest file) are deleted
   *  at boot and daily. Scratch is documented to the agent as disposable. */
  scratch: z
    .object({
      gcDays: z.number().int().positive().default(14),
    })
    .default({ gcDays: 14 }),
  /** Workflow history retention (workflow-retention): the Workflow DevKit tables
   *  (`workflow_runs` + its events/steps/stream_chunks) have NO built-in expiry and grow
   *  unbounded. Terminal runs older than `retentionDays` are pruned at boot and daily;
   *  active (pending/running) runs are never touched. Set to 0 to disable the sweep. */
  workflow: z
    .object({
      retentionDays: z.number().int().nonnegative().default(30),
    })
    .default({ retentionDays: 30 }),
  /**
   * Countries whose mobile numbers can be texted a sign-in code, as two-letter codes. Kept short on
   * purpose: each text costs money, and far more in some countries. The ones Sunny knows are in
   * src/app-channel/smsCountries.ts.
   */
  smsCountries: z.array(z.string()).default(['US', 'CA']),
  /** Always-on skills index budget (agent-skills D-SK2) + optional dedicated repo (D-SK8). */
  skills: z
    .object({
      /** Max skills shown in the always-on index (rest are dropped, names retained later). */
      maxSkills: z.number().int().positive().default(20),
      /** Max chars per skill description in the index. */
      descriptionMaxChars: z.number().int().positive().default(280),
      /** Primary canonical skill repo (owner/repo or URL): the WRITABLE store of record
       *  for self-authored skills, cloned to `~/.sunny/skills/authored` (D-SK8). */
      repo: z.string().optional(),
      /** Additional OWNED skill repos (owner/repo or URL): read-only sources cloned to
       *  `~/.sunny/skills/trusted/<slug>` and ff-synced alongside the primary (D-SK8). Add
       *  more anytime; Sunny never writes to these. */
      repos: z.array(z.string()).default([]),
    })
    .default({ maxSkills: 20, descriptionMaxChars: 280, repos: [] }),
  server: z
    .object({
      /** HTTP webhook listener port (task 2.2). */
      port: z.number().int().positive().default(8787),
      /** Inbound webhook path Sendblue POSTs to. */
      webhookPath: z.string().default('/webhooks/sendblue'),
    })
    .default({ port: 8787, webhookPath: '/webhooks/sendblue' }),
});

export type SunnyConfig = z.infer<typeof ConfigSchema> & {
  /** Absolute path to the runtime dir (`~/.sunny`), injected at load time. */
  runtimeDir: string;
  /** Everyone who may use Sunny, loaded from the database. Read it with `accountsOf(config)`. */
  accounts?: AccountDirectory;
};

/** Resolve the runtime dir (`~/.sunny`, overridable via SUNNY_HOME). A plain
 *  namespace directory — NOT a git repo (runtime-home). `config.json` lives here as
 *  local, unsynced bootstrap; durable state lives in the `state/` repo (see
 *  {@link stateDir}) and skills/media are independent siblings. */
export function runtimeDir(): string {
  return process.env.SUNNY_HOME ?? join(homedir(), '.sunny');
}

/** The `state` repository working tree (`~/.sunny/state`, runtime-home). A git repo
 *  tracking the CODE-WRITTEN durable record — memory, the credential registry, standing
 *  schedules, and the MCP registry — backed by an owner-controlled private remote
 *  (`config.state.repo`). Written only by the runtime's own code paths (the agent's file
 *  tools refuse it); agent-authored artifacts live in `data/`. A sibling of `data/`,
 *  `skills/`, and `media/`, so no repo nests inside another's tracked tree. */
export function stateDir(runtimeDir: string): string {
  return join(runtimeDir, 'state');
}

/** A file in an account's registries (credentials, MCP servers), from its `configFor` runtimeDir: where
 *  it is, and how to commit it. They all live in the one `state` repo. */
export function registryFile(
  home: string,
  name: string,
): { path: string; runtimeDir: string; inState: string } {
  const [, root = home, slug] = /^(.*)\/accounts\/([a-z0-9-]+)$/.exec(home) ?? [];
  const inState = slug ? `accounts/${slug}/${name}` : name;
  return { path: join(stateDir(root), inState), runtimeDir: root, inState };
}

/** Whether a `configFor` runtimeDir is a member's. What it connects to was chosen by someone who must
 *  not reach this host's network or its vault. */
export function isMemberHome(home: string): boolean {
  return registryFile(home, '').runtimeDir !== home;
}

/** The `data` repository working tree (`~/.sunny/data`, runtime-home-data-split). A git
 *  repo holding durable artifacts the AGENT authors — sites, projects, structured working
 *  state — persisted by a periodic sweep commit (the agent just writes files, never git).
 *  Optional private remote (`config.data.repo`). A sibling of `state/`. */
export function dataDir(runtimeDir: string): string {
  return join(runtimeDir, 'data');
}

/** Site working dirs (e.g. the website-builder skill's output): `~/.sunny/data/sites`,
 *  tracked by the `data` repo. */
export function sitesDir(runtimeDir: string): string {
  return join(dataDir(runtimeDir), 'sites');
}

/** The agent's scratch space (`~/.sunny/scratch`): temporary/working files — downloads,
 *  intermediate outputs, one-off script results. Machine-local, untracked (a SIBLING of
 *  `state/` and `data/`, never inside either), and garbage-collected (`config.scratch.gcDays`)
 *  so throwaway files neither pile up nor get committed anywhere. Durable artifacts have
 *  homes: sites/projects → `data/`, skills → the authored repo, knowledge → memory.
 *  Created at boot; the prompt teaches the agent the convention. */
export function scratchDir(runtimeDir: string): string {
  return join(runtimeDir, 'scratch');
}

/**
 * Load `~/.sunny/config.json`, creating the runtime dir and seeding a default
 * config file on first run (D-PS5). `config.json` is the LOCAL, UNSYNCED bootstrap
 * (runtime-home): it names the `state` and `skills` remotes that Sunny clones from,
 * so it must exist before any clone and is never tracked by the `state` repo. The
 * `state/` repo and skill clones are materialized later (initMemory / initSkills).
 */
export function loadConfig(): SunnyConfig {
  const dir = runtimeDir();
  mkdirSync(dir, { recursive: true });

  const configPath = join(dir, 'config.json');
  if (!existsSync(configPath)) {
    writeFileSync(configPath, readSeedFile('config.json'), { mode: 0o644 });
  }

  const raw: unknown = JSON.parse(readFileSync(configPath, 'utf8'));
  const parsed = ConfigSchema.parse(raw);
  return { ...parsed, runtimeDir: dir };
}
