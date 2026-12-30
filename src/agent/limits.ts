/**
 * Agent step backstop. The model loops until it stops calling tools on its own
 * (the natural end of a turn/job); this is only a runaway guard so a stuck loop
 * can't spin forever and burn unbounded tokens — NOT a cap on legitimate work.
 * Set high enough that real multi-step work (e.g. building + hosting a site) never
 * hits it. A previous 20-step cap was cutting off real builds mid-flight.
 *
 * Pure constant (no imports) so it is safe to import from workflow/sandbox code.
 */
/** `speechMode: 'direct'`: quiet tool steps before the model is reminded to tell the person what it
 *  is doing. The first reminder comes early (nothing heard yet), later ones only on a long grind.
 *  Prompt wording alone produced no acknowledgments on long jobs (replay, 2026-12-30). */
export const QUIET_STEPS_BEFORE_FIRST_WORD = 3;
export const QUIET_STEPS_BETWEEN_UPDATES = 12;

export const AGENT_STEP_LIMIT = 1000;

/** Bounded fan-out + depth (D-DS8): defaults guarded against the "depth 5 × branching 3 = 243
 *  agents" blowup. A child cannot delegate further unless it is an orchestrator. Pure constants
 *  here (not delegation.ts) so workflow code can quote the cap without dragging in db/runtime. */
export const MAX_CONCURRENT_CHILDREN = 5;
export const MAX_DELEGATION_DEPTH = 2;

/**
 * Delegated-child spend ceiling (subagent-hardening, 2026-07-12). A child run may never spend
 * more than this many dollars of model usage, caching included. Enforced in the agent loop
 * from per-step usage: at SOFT_FRACTION a wrap-up notice is folded into the prompt (the child
 * is told to stop working and report), at 1.0 the loop stops. The 2026-07-12 marathon burned
 * ~$171 without either; a healthy sibling shipped a PR for ~$14.
 */
export const SUBAGENT_BUDGET_USD = 50;
export const SUBAGENT_BUDGET_SOFT_FRACTION = 0.9;

/** Child step backstop — secondary to the dollar budget. Raised from 400 (2026-12-30): on
 *  DeepSeek 400 steps cost a few dollars, so the backstop would cut real work off first. */
export const SUBAGENT_STEP_LIMIT = AGENT_STEP_LIMIT;

/**
 * Child wall-clock cap (supervisor-enforced): catches a run that is NOT burning budget but
 * never finishes — a hung stream, an infinite wait — which the dollar budget can't see.
 * Generous: a budget-bound run at the measured cadence (~1 generation/min) ends well before it.
 */
export const SUBAGENT_MAX_RUNTIME_MS = 4 * 60 * 60 * 1000;

/**
 * Dollar rates for the child budget meter, per MILLION tokens: `deepseek/deepseek-v4.1-flash-1214`
 * at the MOST EXPENSIVE OpenRouter provider (2026-12-30). We route by latency, so any provider can
 * serve a call; the median one costs about a ninth of this. Pricing at the top keeps
 * SUBAGENT_BUDGET_USD a true ceiling. Revisit if DEFAULT_CHILD_MODEL or CHILD_MODELS change. When a
 * step's usage lacks the input split, the meter prices ALL its input at the cache-write rate: on a
 * hard budget, overcounting beats undercounting.
 */
export const SUBAGENT_TOKEN_RATES_USD_PER_MTOK = {
  input: 0.9,
  cacheRead: 0.09,
  cacheWrite: 0.9,
  output: 3.65,
} as const;
