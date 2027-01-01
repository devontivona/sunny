import type { Delivery } from '../src/agent/turn.js';
import type { SunnyConfig } from '../src/config/index.js';
import type { TaskFields } from '../src/tasks/index.js';
import type { TaskStatus } from '../src/tasks/status.js';
import type { MemoryWriteInput } from '../src/memory/index.js';

/** The behavioral dimensions the dataset covers (agent-evals spec). */
export type Dimension = 'elicitation' | 'memory' | 'tool-selection' | 'welcome';

/** One tool call observed in the turn's trajectory (name + parsed input). */
export interface ToolCallRecord {
  name: string;
  input: unknown;
}

/**
 * The captured outcome of a turn — what graders read (design D7). Assembled from the persisted
 * D-MG9 turn parts (the turn's tool calls + the `delivered` classification) plus the fake
 * gateway's captured outbound. NOT database state.
 */
export interface Trajectory {
  /** Every tool call in the turn, in order (incl. `send_message`). */
  toolCalls: ToolCallRecord[];
  /** The user-facing bubbles delivered via `send_message` (or the fallback). */
  sends: string[];
  /** How the reply reached the user (D-MG8). */
  delivered: Delivery;
  /** Whether the delivery-recovery backstop fired to rescue a missed send (D-MG8). */
  recovered: boolean;
  /** The user-facing reply text — the judge's `output`. Tool mode: the sends joined.
   *  Text mode: the turn's FINAL text (the delivered bubbles' source). */
  finalText: string;
  /** The never-delivered-raw text: all scratch (tool mode) or the interim narration
   *  (text mode — the translator's source material). */
  scratch: string;
  /** Progress updates the translator relayed (text mode; empty in tool mode). */
  translatorUpdates: string[];
  /** The interim narration of a text-mode turn ('' in tool mode; = scratch there). */
  interimText: string;
  /** Cases with `setup.newcomer`: the whole conversation, what Sunny did in each turn, and the
   *  name their account ended up with. */
  conversation?: { from: 'them' | 'sunny'; text: string; tools: ToolCallRecord[] }[];
  savedName?: string | null;
  /** Token usage of the turn under test (from the persisted D-MG9 metadata), for cost. */
  usage: TurnUsage;
}

export interface TurnUsage {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
}

/** The verdict of one grader for one run. */
export interface GradeResult {
  name: string;
  pass: boolean;
  /** 0..1 — 1 for a passing programmatic grader; the judge's score otherwise. */
  score: number;
  rationale?: string;
  /** Advisory results are recorded per-grader (quality metrics to track) but do
   *  NOT flip the case's pass/fail — e.g. scratch-quality on a delivered turn. */
  advisory?: boolean;
}

/** A grader reads the trajectory (and the case) and returns a verdict. */
export type Grader = (t: Trajectory, c: EvalCase) => GradeResult | Promise<GradeResult>;

/** A prior message to seed before the turn under test. */
export interface ConversationSeed {
  role: 'user' | 'assistant';
  /** User text, or (assistant, when `sends` is absent) the single delivered bubble. */
  text: string;
  senderName?: string;
  /** Assistant only: private scratch text persisted alongside the sends — used by
   *  deliberately "poisoned-history" cases that reproduce the in-context precedent
   *  of a past miss (scratch with no sends). Seeded via `appendTurn` with a real
   *  D-MG9 payload shape, not `appendOutbound`. */
  scratch?: string;
  /** Assistant only: multiple delivered bubbles (each a `send_message` tool part). */
  sends?: string[];
}

/** One REAL captured turn for a fixture-from-a-trace (built by `evals/capture-turn.ts`
 *  from the persisted Postgres rows). Seeded verbatim through the store so the loop
 *  reconstructs the EXACT production history a turn ran against. */
export interface FixtureTurn {
  role: 'user' | 'assistant';
  /** Flattened text projection (delivered/inbound text). */
  text: string;
  /** The rich `UIMessage` payload — for an assistant turn this carries the scratch +
   *  every tool part incl. `send_message`, seeded via `appendTurn` so history (and the
   *  send/scratch ratio that drives elicitation) reconstructs faithfully. */
  payload?: unknown;
}

export interface EvalCaseSetup {
  /** Seeded memory core, written through the REAL `applyMemoryWrite` (D15). */
  memory?: MemoryWriteInput[];
  /** Prior conversation, seeded through the REAL store APIs. */
  conversation?: ConversationSeed[];
  /** REAL captured turns (from `evals/capture-turn.ts`) seeded verbatim — assistant turns
   *  via `appendTurn` with their raw `UIMessage` payload — so the loop replays the exact
   *  production history. This is how a fixture-from-a-real-conversation drives the eval. */
  fixtureTurns?: FixtureTurn[];
  /** Snapshot of the real memory core (USER/SUNNY/INDEX) captured with the fixture, written
   *  to the eval runtime's memory files so `buildSystemPrompt` reconstructs the SAME system
   *  prompt production used. WITHOUT this the eval is ~half the prompt short (incl. SUNNY.md's
   *  behavior conventions) and elicitation rates are not production-representative. */
  memoryCore?: { user?: string; sunny?: string; index?: string };
  /** Tasks already on the owner's list. */
  tasks?: (TaskFields & { id: string; title: string; status: TaskStatus })[];
  /** Config overrides (e.g. a small `recentWindowSize` to push an archive out of window). */
  config?: Partial<SunnyConfig>;
  isOwner?: boolean;
  /** The turn is a member's, in their own app chat, instead of the owner's. */
  member?: boolean;
  /** Families this person is in, and what each shares. "Home" is the two owners' own, as it is after
   *  their memory was sorted; the owner is in it already. */
  families?: { name: string; with?: string[]; notes?: Record<string, string> }[];
  /** Messages others had Sunny pass on to this person, before the turn. */
  passedOn?: { from: string; text: string }[];
  /** Implies `member`: someone who just signed up. Sunny speaks first, unless `typedFirst`, where
   *  the first input was sent before the hello. `invitedTo`: a family waiting for their answer. */
  newcomer?: { typedFirst?: boolean; invitedTo?: string };
  isGroup?: boolean;
}

/**
 * A versioned eval case (task 7.2). Typed TS module (design D14): declares its
 * setup, input message(s), and the graders that judge it. Cases live as
 * reviewable files under `evals/cases/**`.
 */
export interface EvalCase {
  name: string;
  dimension: Dimension;
  setup?: EvalCaseSetup;
  /** The user message(s) for the turn(s) under test. */
  input: string | string[];
  graders: Grader[];
  /** Per-case pass-rate threshold (overrides the dimension/run default). */
  threshold?: number;
  /** Per-case run watchdog override (ms) for legitimately slow cases (e.g. the
   *  token-heavy real-batches fixture); default is EVAL_RUN_TIMEOUT_MS. */
  timeoutMs?: number;
  /**
   * What history the graded turn runs against (seed-audit policy). `live` — the
   * model generates its own history turn-by-turn (default when nothing is seeded;
   * realistic by construction). `seeded-clean` — hand-seeded well-formed history.
   * `seeded-poisoned` — history deliberately contains the bad precedent (scratch-only
   * turns / real captured misses); measures robustness, reported separately so it
   * doesn't blur clean-history elicitation.
   */
  history?: HistoryTier;
}

export type HistoryTier = 'live' | 'seeded-clean' | 'seeded-poisoned';

/** Resolve a case's history tier: explicit tag wins; fixtures from production
 *  traces default to poisoned (they replay whatever precedent production had);
 *  hand-seeded conversations default to clean; nothing seeded is live. */
export function historyTier(c: EvalCase): HistoryTier {
  if (c.history) return c.history;
  if (c.setup?.fixtureTurns?.length) return 'seeded-poisoned';
  if (c.setup?.conversation?.length) return 'seeded-clean';
  return 'live';
}
