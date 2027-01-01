import type {
  LanguageModelUsage,
  ModelCallStreamPart,
  ModelMessage,
} from '../src/agent/aiTypes.js';
import { WorkflowAgent } from '@ai-sdk/workflow';
import { jsonSchema, tool } from '@ai-sdk/provider-utils';
import { getWritable } from 'workflow';
import {
  AGENT_STEP_LIMIT,
  QUIET_STEPS_BEFORE_FIRST_WORD,
  QUIET_STEPS_BETWEEN_UPDATES,
  SUBAGENT_BUDGET_SOFT_FRACTION,
} from '../src/agent/limits.js';
import {
  estimateStepsCostUsd,
  moveCacheBreakpoint,
  restoreNarration,
  type TokenRatesUsdPerMtok,
} from '../src/agent/stepHistory.js';
import { finalizeSpeech } from '../src/agent/voice.js';
import { BASH_TOOL_SPECS } from '../src/agent/tools/bashSpecs.js';
import type { BashToolInput, FileReadToolInput } from '../src/agent/tools/bashSpecs.js';
import { FILE_TOOL_SPECS } from '../src/agent/tools/fileSpecs.js';
import { VIEW_IMAGE_SPEC, type ViewImageOutput } from '../src/agent/tools/viewImageSpec.js';
import type { FileEditToolInput, FileWriteToolInput } from '../src/agent/tools/fileSpecs.js';
import { MEMORY_TOOL_SPECS } from '../src/agent/tools/memorySpecs.js';
import {
  ANYONE_TASK_TOOL_SPECS,
  TASK_TOOL_SPECS,
  type TaskListInput,
  type TaskScope,
  type TaskWriteInput,
} from '../src/agent/tools/taskSpecs.js';
import {
  APP_TOOL_SPECS,
  type AppListInput,
  type AppWriteInput,
} from '../src/agent/tools/appSpecs.js';
import {
  WEB_TOOL_SPECS,
  type WebFetchInput,
  type WebSearchInput,
} from '../src/agent/tools/webSpecs.js';
import { RUNS_TOOL_SPECS } from '../src/agent/tools/scheduleSpecs.js';
import {
  CREDENTIAL_MANAGE_SPEC,
  type CredentialManageInput,
} from '../src/agent/tools/credentialManageSpecs.js';
import { MCP_MANAGE_SPEC, type McpManageInput } from '../src/agent/tools/mcpManageSpecs.js';
import type { McpToolDef } from '../src/mcp/turnTools.js';
import type { Audience, Authority, RunIdentity } from '../src/agent/audience.js';
import type { SendResult } from '../src/gateway/types.js';

/**
 * Shared durable-run shell (durable-subagents D-DS11/D-DS14). The conversational turn, background
 * job, scheduled job, and delegated child are the SAME `WorkflowAgent` shell differing only in
 * config; the genuinely shared mechanism lives here so the per-trigger workflow entrypoints
 * (`conversation.ts`, `job.ts`, `scheduledJob.ts`, `subagent.ts`) stay thin and can never drift on
 * the agent loop, the outward-emit path, or the steering fold. WDK identifies a workflow by its
 * function and inputs must be serializable, so each trigger keeps its own thin `'use workflow'`
 * entrypoint that calls these helpers inline — this is "one shell" expressed as shared helpers, not
 * one function. Node-free at module scope (steps dynamic-import runtime modules), matching the rest
 * of the workflow code.
 */

type WorkflowAgentOptions = ConstructorParameters<typeof WorkflowAgent>[0];

/** Mid-run steering config (D-DS4): fold messages that arrive on `inboxThreadId` after the run
 *  starts. `baseExcludeIds` are ids the prompt already contains (the conversation's window;
 *  empty for a child whose only input is its brief); `isGroup` controls the sender prefix. */
export interface SteeringConfig {
  inboxThreadId: string;
  isGroup: boolean;
  baseExcludeIds: string[];
}

/**
 * Interim-progress translator wiring (text-delivery migration, Phase 3). Only the
 * conversational turn in text delivery mode passes this; jobs/children omit it (zero
 * change). `relay` is ONE `'use step'` call supplied by the entrypoint, so on replay the
 * journaled result is reused and an update is never re-composed or re-sent.
 */
export interface TranslatorConfig {
  /** Cadence N (config.translatorEveryNSteps, via the journaled TurnSetup): fires at
   *  `stepNumber >= 1 && (stepNumber - 1) % N === 0` — the FIRST non-terminal step
   *  (the user gets an immediate "on it…" beat), then every N steps (1, 1+N, …). */
  everyNSteps: number;
  /** Compose one short update from the working notes + the last few relayed updates, and send
   *  it. `stepsSinceUpdate` = steps since the last SENT update (or since the turn began).
   *  Returns the sent text, or '' for silence (the translator's default).
   *  MUST be a single journaled step: it runs concurrently with the model/tool loop, and a
   *  second step chained after it would be created at a nondeterministic point, which kills the
   *  run on replay (CORRUPTED_EVENT_LOG, 2026-12-30). */
  relay: (
    interim: string,
    recentUpdates: string[],
    stepNumber: number,
    stepsSinceUpdate: number,
  ) => Promise<string>;
}

type StepText = { content: ReadonlyArray<{ type: string; text?: string }> };

/** Text the model wrote alongside step `step`'s tool calls, and whether it reached the person. */
export interface SpokenText {
  step: number;
  text: string;
  sent: boolean;
}

export interface StreamAgentOpts {
  model: WorkflowAgentOptions['model'];
  instructions: WorkflowAgentOptions['instructions'];
  tools: WorkflowAgentOptions['tools'];
  providerOptions?: WorkflowAgentOptions['providerOptions'];
  /** The initial prompt (a window for the conversation; one user message for a job/child). */
  messages: ModelMessage[];
  /** Present for steerable runs (conversation, child); omit for one-shot jobs. */
  steering?: SteeringConfig;
  /** Present for the text-mode conversational turn; omit everywhere else. */
  translator?: TranslatorConfig;
  /**
   * `speechMode: 'direct'`: send the text the model writes alongside tool calls, BEFORE those
   * tools run. Must be a journaled step that resolves to whether it was sent (never throws). The
   * text a run ENDS on is not sent here: the caller owns the terminal reply.
   */
  speak?: (text: string) => Promise<boolean>;
  /** Stream chunks to the run's live pane (default). `streamReporter`'s resume turns it off,
   *  because the first pass already closed the run's stream. */
  live?: boolean;
  /**
   * Mid-task `<report>…</report>` block delivery (subagent text-unification): present for
   * the delegated-child profile only. Each step's freshly generated text is scanned for
   * COMPLETE blocks at the step boundary (the same journaled-cursor pattern as the
   * translator fold) and each block's content is delivered via `send` (a memoized step —
   * replays never re-send) while the child keeps working. Blocks are child-authored and
   * deliberate, so they deliver regardless of folded steers. Blocks in the FINAL step's
   * text never reach a prepareStep — the caller handles those terminally.
   */
  reportBlocks?: { send: (text: string) => Promise<unknown> };
  /**
   * Run bounds (subagent-hardening): `stepLimit` overrides the AGENT_STEP_LIMIT backstop;
   * `budget` is a HARD dollar ceiling metered from per-step usage — at
   * SUBAGENT_BUDGET_SOFT_FRACTION a wrap-up notice folds into the prompt (report now, stop
   * working), at 1.0 the loop stops. Omitted for the conversation (the turn watchdog owns it).
   */
  limits?: {
    stepLimit?: number;
    budget?: { usd: number; rates: TokenRatesUsdPerMtok };
  };
}

/**
 * Run the agent loop once — the shared body every profile used to duplicate: construct the
 * `WorkflowAgent`, stream with the standard durable wiring (`getWritable` to the run stream,
 * `stopWhen` at the step limit, WorkflowAgent telemetry OFF — it dispatches from the WDK isolated
 * `node:vm` realm the global telemetry integration can't reach AND that realm replays on every
 * resume, see vercel/ai #12164; durable-run generation spans are emitted instead by the
 * `ObservedLanguageModel` the profiles wrap their model in, host-side and exactly-once), and,
 * when `steering` is set, fold mid-run arrivals via `loadSteers` in `prepareStep` (no second
 * stream consumer, deterministic on replay). Returns the run `result`, the captured `usage`, and
 * the ids it folded (so the caller can mark exactly the window + folded steers answered).
 */
export async function streamAgent(opts: StreamAgentOpts): Promise<{
  result: Awaited<ReturnType<InstanceType<typeof WorkflowAgent>['stream']>>;
  usage: LanguageModelUsage | undefined;
  foldedIds: string[];
  /** The progress updates the translator relayed this turn (text mode; else empty). */
  translatorUpdates: { text: string; step: number }[];
  /** Mid-task report blocks delivered to the parent (child profile; else empty). */
  reportsSent: string[];
  /** Mid-turn text passed to `speak`, by step index (else empty). */
  spoken: SpokenText[];
}> {
  let usage: LanguageModelUsage | undefined;
  const agent = new WorkflowAgent({
    model: opts.model,
    instructions: opts.instructions,
    tools: opts.tools,
    providerOptions: opts.providerOptions,
    onEnd: (e) => {
      usage = e.totalUsage;
    },
  });

  // Ids already seen by the model — the base prompt (window) plus steers folded so far — so
  // `loadSteers` only returns genuinely new mid-run arrivals.
  const foldedIds: string[] = [];
  const steering = opts.steering;

  // Translator fold state (text mode). Both derive purely from journaled step results —
  // `steps` reconstructs identically on replay and compose/send are memoized steps — so,
  // like `foldedIds`, they are deterministic across replays. The cursor indexes into
  // `steps` (NOT `messages`): on a tool-calls finish the agent's conversation prompt
  // carries only the tool calls — the step's narration TEXT lives only in
  // `steps[].content` (see @ai-sdk/workflow dist, conversationPrompt assembly).
  const translatorUpdates: { text: string; step: number }[] = [];
  let translatorCursor = 0;
  // The in-flight progress update (one `relay` step), launched on a cadence step WITHOUT blocking
  // that step's model call: it runs concurrently with the next `doStreamStep` (it used to add
  // ~1.5s of serialized Haiku latency per update). At most one is in flight: every
  // `prepareStep` settles it first, and the run settles it before returning, so translator
  // state only changes at deterministic points and an update always lands before the final
  // reply. Only a SINGLE step may be detached like this: see `TranslatorConfig.relay`.
  let pendingTranslator: Promise<void> | null = null;
  // Read through a function: TS can't see the closure assignment and would narrow to `null`.
  const inFlightTranslator = (): Promise<void> | null => pendingTranslator;

  // Direct-speech state. `liveSteps` is the loop's own steps array, captured from `prepareStep`
  // because the tool-start callback isn't given the step's text. Steps are claimed synchronously,
  // so parallel tools in one step share a single send and all wait for it: the send is always
  // created at the same point in the event log, which replay requires.
  const spoken: SpokenText[] = [];
  let liveSteps: ReadonlyArray<StepText> = [];
  let speakCursor = 0;
  let quietSince = 0; // the step the person last heard from Sunny, or was last due to
  let speaking: Promise<void> = Promise.resolve();
  const speakNewText = (): Promise<void> => {
    const speak = opts.speak;
    if (!speak) return speaking;
    while (speakCursor < liveSteps.length) {
      const step = speakCursor++;
      const { final: text } = finalizeSpeech(stepNarrationText([liveSteps[step]!]), 'speaker');
      if (!text.trim()) continue;
      speaking = speaking.then(async () => {
        spoken.push({ step, text: text.trim(), sent: await speak(text.trim()) });
        quietSince = step + 1;
      });
    }
    return speaking;
  };

  // Report-block fold state (child profile). Same determinism argument as the translator
  // cursor: derives purely from journaled step results; `send` is a memoized step.
  const reportsSent: string[] = [];
  let reportCursor = 0;

  // Run-bounds state (subagent-hardening). Both derive purely from journaled step results
  // (usage is part of each step), so — like `foldedIds` — they reconstruct identically on
  // replay. The moving cache-breakpoint index tracks OUR breakpoint only; profile statics
  // (window-tail, compaction summary) live at other indices and are never touched.
  const stepLimit = opts.limits?.stepLimit ?? AGENT_STEP_LIMIT;
  const budget = opts.limits?.budget;
  let budgetNoticeFolded = false;
  let movingBreakpointIdx = -1;

  // `prepareStep` is always present so its params infer from `agent.stream` (contextual typing); a
  // run with no `steering`/`translator` (a one-shot job) just no-ops it. For a steerable run it
  // folds mid-run arrivals on `inboxThreadId` via `loadSteers` — the double-text seam,
  // deterministic on replay — and, in text mode, relays interim progress on the cadence steps.
  let result: Awaited<ReturnType<typeof agent.stream>>;
  try {
    result = await agent.stream({
      messages: opts.messages,
      ...(opts.live === false ? {} : { writable: getWritable<ModelCallStreamPart>() }),
      stopWhen: ({ steps }) =>
        steps.length >= stepLimit ||
        (budget != null && estimateStepsCostUsd(steps, budget.rates) >= budget.usd),
      telemetry: { isEnabled: false },
      ...(opts.speak ? { onToolExecutionStart: () => speakNewText() } : {}),
      prepareStep: async ({ stepNumber, messages, steps }) => {
        liveSteps = steps;
        if (stepNumber === 0) return {};
        // Normally a no-op: catches a step whose tools never started (e.g. an invalid call).
        await speakNewText();
        if (pendingTranslator) {
          const settling = pendingTranslator;
          pendingTranslator = null;
          await settling;
        }
        let working = messages;
        let folded = false;
        if (steering) {
          const steers = await loadSteersStep(
            steering.inboxThreadId,
            [...steering.baseExcludeIds, ...foldedIds],
            steering.isGroup,
          );
          if (steers.ids.length > 0) {
            foldedIds.push(...steers.ids);
            // Steers are pre-converted model messages (text AND media — multipart-coalesce v2),
            // rendered by the same pipeline as the prompt window.
            working = [...working, ...(steers.messages as typeof messages)];
            folded = true;
          }
        }

        // Progress translator (text mode): on cadence steps, relay the narration written since
        // the last update. Skipped when a steer folded THIS step — fresh user input beats stale
        // progress, and the model is about to react to it anyway. The cursor advances whenever
        // the trigger fires (even on empty narration or a declined update), so each pass sees
        // only genuinely new notes.
        // Mid-task report blocks (child profile): scan the steps completed since the last
        // boundary for complete <report> blocks and deliver each immediately.
        if (opts.reportBlocks) {
          const { extractReportBlocks } = await import('../src/agent/delivery.js');
          const newText = stepNarrationText(steps.slice(reportCursor));
          reportCursor = steps.length;
          for (const report of extractReportBlocks(newText).reports) {
            await opts.reportBlocks.send(report);
            reportsSent.push(report);
          }
        }

        const tr = opts.translator;
        if (tr && !folded && (stepNumber - 1) % tr.everyNSteps === 0) {
          // Notes ACCUMULATE across declined beats: the cursor advances only when an update
          // is actually sent. (2026-07-05 investigation: advancing on decline gave every
          // beat a ~3-step window, so the translator's "quick work" rule matched every
          // window of a 15-step turn — 9/9 declines on exactly the turns the feature is
          // for. Accumulation lets long-task evidence build until it has a reason to speak.)
          const interim = stepNarration(steps.slice(translatorCursor));
          if (interim) {
            const lastUpdateStep = translatorUpdates[translatorUpdates.length - 1]?.step ?? 0;
            const recent = translatorUpdates.slice(-3).map((u) => u.text);
            const cursorAtLaunch = steps.length;
            pendingTranslator = (async () => {
              const update = (
                await tr.relay(interim, recent, stepNumber, stepNumber - lastUpdateStep)
              ).trim();
              if (update) {
                translatorUpdates.push({ text: update, step: stepNumber });
                translatorCursor = cursorAtLaunch;
              }
            })();
          }
        }

        // Quiet-stretch reminder (direct speech): counted in steps, so it replays identically.
        const quietLimit =
          quietSince === 0 ? QUIET_STEPS_BEFORE_FIRST_WORD : QUIET_STEPS_BETWEEN_UPDATES;
        if (opts.speak && !folded && stepNumber - quietSince >= quietLimit) {
          quietSince = stepNumber;
          working = [
            ...working,
            {
              role: 'user',
              content: [
                {
                  type: 'text',
                  text:
                    `[QUIET NOTICE: you have been working for a while and the person has heard ` +
                    `nothing${spoken.length > 0 ? ' since your last message' : ''}. If you are ready ` +
                    `to answer, answer now. If there is more to do, write one short sentence ` +
                    `alongside your next tool call saying what you are working on for them, in ` +
                    `plain words, with no results you have not confirmed. Then carry on quietly. ` +
                    `Do not mention this notice.]`,
                },
              ],
            },
          ];
        }

        // Budget soft landing (subagent-hardening): once, at the soft fraction, tell the child
        // its money is nearly gone so it takes the report-and-stop exit ON PURPOSE instead of
        // being cut off mid-thought by `stopWhen` at the hard ceiling.
        if (budget && !budgetNoticeFolded) {
          const spent = estimateStepsCostUsd(steps, budget.rates);
          if (spent >= budget.usd * SUBAGENT_BUDGET_SOFT_FRACTION) {
            budgetNoticeFolded = true;
            working = [
              ...working,
              {
                role: 'user',
                content: [
                  {
                    type: 'text',
                    text:
                      `[RUN BUDGET NOTICE — you have spent ~$${spent.toFixed(0)} of this run's ` +
                      `$${budget.usd.toFixed(0)} model-usage budget; the run is force-stopped at ` +
                      `the ceiling. Stop investigating NOW. Write your findings as your report: ` +
                      `what you established, what remains open, and your best recommendation. ` +
                      `Do not start new work.]`,
                  },
                ],
              },
            ];
          }
        }

        // Narration repair + incremental cache breakpoint (subagent-hardening; see
        // src/agent/stepHistory.ts). Upstream drops each step's TEXT from the conversation
        // prompt — restore it so the model can see its own conclusions — then move the cache
        // breakpoint to the new tail so step N+1 reads everything before it at cached price.
        // The returned array REPLACES the loop's conversation prompt, so both survive to
        // every later step.
        const repaired = restoreNarration(working, steps);
        const moved = moveCacheBreakpoint(repaired.messages, movingBreakpointIdx);
        movingBreakpointIdx = moved.index;
        return { messages: moved.messages };
      },
    });
  } catch (err) {
    // The run failed: don't leave a dangling progress update as an unhandled rejection.
    await inFlightTranslator()?.catch(() => undefined);
    throw err;
  }
  // A progress update launched on the final step must land (and be recorded) before the
  // caller delivers the final reply.
  const lastUpdate = inFlightTranslator();
  if (lastUpdate) await lastUpdate;

  return { result, usage, foldedIds, translatorUpdates, reportsSent, spoken };
}

/** Steps the one resume may take: enough to save a file and write the report, not to start over. */
const RESUME_STEP_LIMIT = 30;

/**
 * Run a REPORTER (delegated child, scheduled job) to a finished report. If the model hits its
 * output limit, resume ONCE with everything gathered so far still in context and tell it to write
 * the report. On 2026-12-30 a child had collected all its data, spent its whole allowance on
 * private reasoning, and the work was thrown away. `cutOff` is set when the run still ended
 * without finishing; `text` is then whatever partial text the last step left.
 */
export async function streamReporter(opts: StreamAgentOpts): Promise<{
  text: string;
  cutOff: string | undefined;
  /** Text written between tool calls across the whole run: the fallback when `text` is empty. */
  notes: string;
  foldedIds: string[];
  reportsSent: string[];
}> {
  const first = await streamAgent(opts);
  const runs = [first];
  if (first.result.steps.at(-1)?.finishReason === 'length') {
    const partial = lastStepText(first.result.steps);
    runs.push(
      await streamAgent({
        ...opts,
        live: false,
        messages: [
          // The returned history leads with the system prompt; `instructions` re-adds it.
          ...first.result.messages.filter((m) => m.role !== 'system'),
          ...(partial ? [{ role: 'assistant' as const, content: partial }] : []),
          {
            role: 'user' as const,
            content:
              `[OUTPUT LIMIT NOTICE: your last response was cut off because it hit the output ` +
              `limit, and none of it was delivered. Everything you gathered is above. Do not ` +
              `redo that work or re-analyze it at length: save any file the task asks for, then ` +
              `write your complete final report now.]`,
          },
        ],
        limits: { ...opts.limits, stepLimit: RESUME_STEP_LIMIT },
        ...(opts.steering
          ? {
              steering: {
                ...opts.steering,
                baseExcludeIds: [...opts.steering.baseExcludeIds, ...first.foldedIds],
              },
            }
          : {}),
      }),
    );
  }
  const { result } = runs[runs.length - 1]!;
  const cutOff = cutOffReason(result.steps.at(-1)?.finishReason);
  return {
    text: cutOff ? lastStepText(result.steps) : finalAssistantText(result.messages),
    cutOff,
    notes: runs
      .map((r) => stepNarrationText(r.result.steps))
      .filter(Boolean)
      .join('\n')
      .trim(),
    foldedIds: runs.flatMap((r) => r.foldedIds),
    reportsSent: runs.flatMap((r) => r.reportsSent),
  };
}

/** Why a run ended before finishing its report, or undefined for a normal end. A last step that
 *  still wanted tools means the step/budget limit stopped the loop. */
function cutOffReason(finishReason: string | undefined): string | undefined {
  switch (finishReason) {
    case 'length':
      return 'it ran out of output length';
    case 'tool-calls':
      return 'it hit its step or budget limit mid-task';
    case 'error':
    case 'content-filter':
      return `its last model call ended abnormally (${finishReason})`;
    default:
      return undefined;
  }
}

/** Label what survives an unfinished run, so Sunny neither treats it as a result nor tells the
 *  user the work is still going. */
export function incompleteReport(reason: string, text: string): string {
  return (
    `[INCOMPLETE: this run has ended without finishing its report because ${reason}. Nothing is ` +
    `still working on it: start it again if it is still wanted, or say it did not finish. ` +
    (text
      ? `What follows is partial text or working notes, not a finished result.]\n\n${text}`
      : `It left no notes.]`)
  );
}

/** The plain narration TEXT of a run of steps (no tool-call log lines) — the report-block
 *  scan source. */
function stepNarrationText(
  steps: ReadonlyArray<{ content: ReadonlyArray<{ type: string; text?: string }> }>,
): string {
  const texts: string[] = [];
  for (const s of steps) {
    for (const p of s.content) {
      if (p.type === 'text' && p.text?.trim()) texts.push(p.text);
    }
  }
  return texts.join('\n');
}

/**
 * The working notes of a run of steps — the translator's interim source: any narration
 * TEXT the model wrote, plus a brief line per TOOL CALL (`[ran bash: curl …]`, the
 * recovery-pass transcript trick). The tool-call log matters: with extended thinking on,
 * the model narrates into private reasoning (dropped), not text — measured across a full
 * grid, multi-step turns produced ZERO narration text, so tool calls are usually the only
 * observable progress signal. Read from `steps[].content` (each step's freshly generated
 * parts): on a tool-calls finish the agent's conversation prompt keeps only the tool
 * calls, so this exists NOWHERE else mid-run. Structural type: only `content` is touched.
 */
function stepNarration(
  steps: ReadonlyArray<{
    content: ReadonlyArray<{ type: string; text?: string; toolName?: string; input?: unknown }>;
  }>,
): string {
  const brief = (v: unknown): string => {
    const s = typeof v === 'string' ? v : JSON.stringify(v ?? '');
    return s.length > 120 ? `${s.slice(0, 120)}…` : s;
  };
  const lines: string[] = [];
  for (const s of steps) {
    for (const p of s.content) {
      if (p.type === 'text' && p.text?.trim()) {
        lines.push(p.text.trim());
      } else if (p.type === 'tool-call' && p.toolName) {
        const input = p.input as Record<string, unknown> | undefined;
        lines.push(`[ran ${p.toolName}: ${brief(input?.command ?? input)}]`);
      }
    }
  }
  return lines.join('\n').trim();
}

/** What a run speaks: plain text, or text with one outbound attachment (the chat lane's
 *  media path — required media aborts the whole send when undeliverable, per
 *  image-send-integrity). Reports (agent lane) are text-only: media rides by PATH in the
 *  report and the mediating turn sends it (D-VL9). */
export interface SpeechContent {
  text: string;
  attachment?: { pathOrUrl: string; required?: boolean };
}

/**
 * The single delivery bus (run-audiences D-RA15; unified-voice-layer, audience collapse).
 * Dispatch on WHO READS the text — the three audience kinds — after resolving the mailbox
 * (byPerson → the roster member's bound DM at delivery time, notifying the owner when
 * unresolvable, D-RA2; byThread → that thread). Memoized as a `'use step'`, so a replayed run
 * never re-emits.
 *  - nobody → nothing (the run's result is recorded elsewhere; fan-out is the `message` tool).
 *  - agent  → the mailbox's AGENT reads it: appended as an attributed report
 *             (`<from.name> (<from.kind>): …`) and — for a real conversation thread — the
 *             thread's run-supply is woken so a conversational turn mediates it. A detached
 *             (`subagent:`) inbox is appended without waking (an in-flight recipient folds it
 *             via `loadSteers`; a finished one is run-to-completion). `from` (the reporting
 *             run's identity) is REQUIRED — every agent delivery is attributed. Text-only.
 *  - chat   → the mailbox's PEOPLE read it: gateway-delivered, returning the SendResult so the
 *             caller can inspect media outcomes. THE one gateway-speech seam: the conversation's
 *             reply lane (terminal reply, backstop, translator updates, send_image) rides this
 *             branch — only the router-minted chat profile constructs the audience (the
 *             one-speaker rule as a constructibility gate at the spawn surfaces).
 */
export async function deliver(
  audience: Audience,
  content: string | SpeechContent,
  from?: RunIdentity,
  opts?: { persist?: boolean },
): Promise<SendResult | undefined> {
  'use step';

  const speech: SpeechContent = typeof content === 'string' ? { text: content } : content;
  if ((!speech.text && !speech.attachment) || audience.kind === 'nobody') return undefined;

  const { getRuntime } = await import('../src/runtime.js');
  const { reportToParent } = await import('../src/agent/delegation.js');
  const runtime = await getRuntime();

  // Resolve the mailbox to a concrete thread.
  let threadId: string;
  if (audience.mailbox.by === 'person') {
    const resolved = await resolvePersonThread(runtime, audience.mailbox.person);
    if (!resolved) {
      await notifyOwnerUndeliverable(runtime, audience.mailbox.person, speech.text);
      return undefined;
    }
    threadId = resolved;
  } else {
    threadId = audience.mailbox.threadId;
  }

  if (audience.kind === 'agent') {
    if (!from) throw new Error('agent-audience delivery requires the reporting run identity');
    // A schedule firing is Sunny starting the conversation; a subagent's report answers one, so
    // it goes back where the work was asked for.
    if (from.kind === 'scheduled') {
      const { proactiveThread } = await import('../src/app-channel/proactive.js');
      threadId = await proactiveThread(runtime, threadId);
    }
    // reportToParent appends the attributed report and wakes a REAL conversation thread's
    // run-supply; a detached (`subagent:`) inbox is appended without waking (an in-flight
    // recipient folds it via `loadSteers`, a finished one is run-to-completion).
    await reportToParent(
      runtime,
      { threadId, fromId: from.id, fromName: from.name },
      speech.text,
      from.kind,
    );
    return undefined;
  }

  // chat: the run participates in the conversation itself.
  return runtime.gateway.send(
    threadId,
    { text: speech.text, ...(speech.attachment ? { attachment: speech.attachment } : {}) },
    { persist: opts?.persist ?? false },
  );
}

/** Resolve a roster member to their existing bound DM thread, or construct one from
 *  `SENDBLUE_FROM_NUMBER`. Returns null when the person is off-roster or no thread can be
 *  formed. Matching + the resolve tail are the SHARED helpers (resolveRosterMember /
 *  resolveMemberThread) — this was the last hand-copied duplicate of that tail
 *  (code-review 2026-07-15). */
async function resolvePersonThread(
  runtime: Awaited<ReturnType<typeof import('../src/runtime.js').getRuntime>>,
  person: string,
): Promise<string | null> {
  const { resolveRosterMember, resolveMemberThread } = await import('../src/agent/audience.js');
  const member = resolveRosterMember(person, runtime.config);
  if (!member) return null;
  return resolveMemberThread(runtime.store, member.identity);
}

/** A `person` audience that couldn't be resolved at delivery time (D-RA2): don't drop the message
 *  silently — surface it to the owner's DM so a scheduled reminder for a never-contacted person
 *  becomes visible instead of vanishing. Best-effort. */
async function notifyOwnerUndeliverable(
  runtime: Awaited<ReturnType<typeof import('../src/runtime.js').getRuntime>>,
  person: string,
  text: string,
): Promise<void> {
  try {
    const { normalize } = await import('../src/gateway/auth.js');
    const { sendblueDmThreadId } = await import('../src/gateway/threadId.js');
    const ownerId = runtime.config.owner.identities[0];
    const from = process.env.SENDBLUE_FROM_NUMBER;
    if (!ownerId || !from) return;
    const ownerThread = sendblueDmThreadId(from, normalize(ownerId));
    const { proactiveThread } = await import('../src/app-channel/proactive.js');
    await runtime.gateway.send(await proactiveThread(runtime, ownerThread), {
      text: `I couldn't reach "${person}" (no conversation with them yet), so this went undelivered: ${text}`,
    });
  } catch {
    // best-effort — never throw out of the bus
  }
}

/**
 * Read messages that arrived on `threadId` that the run hasn't folded yet (D-DS4 steering),
 * excluding ids already seen, CONVERTED to model messages through the same
 * `toModelMessages` pipeline as the prompt window (multipart-coalesce v2, 2026-07-07): a
 * mid-turn image folds as a real inlined image part — the group speaker prefix, media
 * downscaling/caps, and unreadable-file notes all match the window's rendering, because it
 * IS the window's rendering. Shared by the conversation turn (owner double-text) and a child
 * run (parent→child steer via `message`). A `'use step'`, so the converted messages (media
 * parts included — the same journaling cost `loadPending` already pays) are deterministic
 * on replay.
 */
export async function loadSteersStep(
  threadId: string,
  excludeIds: string[],
  isGroup: boolean,
): Promise<{ ids: string[]; messages: ModelMessage[] }> {
  'use step';

  const { getRuntime } = await import('../src/runtime.js');
  const { toModelMessages } = await import('../src/agent/turn.js');
  const { store } = await getRuntime();
  const steers = await store.unansweredSteers(threadId, excludeIds);
  if (steers.length === 0) return { ids: [], messages: [] };
  return {
    ids: steers.map((s) => s.messageId),
    messages: await toModelMessages(steers, isGroup),
  };
}

/** Mark a thread's inbound messages answered (the watermark) — shared across profiles. */
export async function markAnsweredStep(threadId: string, messageIds: string[]): Promise<void> {
  'use step';

  const { getRuntime } = await import('../src/runtime.js');
  const { store } = await getRuntime();
  await store.markAnsweredForThread(threadId, messageIds);
}

/** Final assistant text from a run's messages — the terminal report/deliver payload (D-DS14
 *  `recoverOnMiss: rawtext`). Shared by job/scheduled/child finalize. */
function finalAssistantText(messages: ModelMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m || m.role !== 'assistant') continue;
    if (typeof m.content === 'string') return m.content.trim();
    return m.content
      .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
      .map((p) => p.text)
      .join('')
      .trim();
  }
  return '';
}

/** The text of a run's LAST step. A step cut off mid-generation (`length`, `error`) is never
 *  added to `result.messages`, so its partial text is only here; `finalAssistantText` would
 *  return an earlier step's narration instead. */
function lastStepText(
  steps: ReadonlyArray<{ content: ReadonlyArray<{ type: string; text?: string }> }>,
): string {
  return stepNarrationText(steps.slice(-1)).trim();
}

/** Runtime plus the eval seam that stands in for tools that reach outside (bash, file writes, the
 *  web), so replaying a real conversation can't repeat its side effects. Never set in production. */
type HostToolRuntime = Awaited<ReturnType<typeof import('../src/runtime.js').getRuntime>> & {
  hostToolOverride?: (tool: string, args: unknown) => string;
};

/** Run a host shell command as a durable step (shared host-tool execute). */
export async function bashStep(args: BashToolInput): Promise<string> {
  'use step';

  const { getRuntime } = await import('../src/runtime.js');
  const { execBash } = await import('../src/agent/tools/bash.js');
  const { resolverFromEnv } = await import('../src/credentials/index.js');
  const { config, hostToolOverride } = (await getRuntime()) as HostToolRuntime;
  if (hostToolOverride) return hostToolOverride('bash', args);
  return execBash(config, resolverFromEnv() ?? undefined, {
    command: args.command,
    cwd: args.cwd,
    timeout_ms: args.timeout_ms,
    credentials: args.credentials
      ? Object.fromEntries(Object.entries(args.credentials).map(([k, v]) => [k, String(v)]))
      : undefined,
  });
}

/** Read a host file as a durable step (shared host-tool execute). */
export async function fileReadStep(args: FileReadToolInput): Promise<string> {
  'use step';

  const { readFileSafe } = await import('../src/agent/tools/bash.js');
  return readFileSafe(args.path, {
    offset: args.offset,
    limit: args.limit,
    maxBytes: args.max_bytes,
  });
}

/** `view_image` execution (image-send-integrity): read + downscale a local image so the tool
 *  result shows it to the model as vision content (`viewImageToModelOutput`). Memoized — a
 *  replay reuses the journaled output; the persist boundary strips the preview bytes. */
export async function viewImageStep(path: string): Promise<ViewImageOutput> {
  'use step';

  const { readImageForViewing } = await import('../src/agent/tools/imagePreview.js');
  return readImageForViewing(path);
}

/** Create/overwrite a host file as a durable step (shared host-tool execute). */
export async function fileWriteStep(args: FileWriteToolInput): Promise<string> {
  'use step';

  const { getRuntime } = await import('../src/runtime.js');
  const { hostToolOverride } = (await getRuntime()) as HostToolRuntime;
  if (hostToolOverride) return hostToolOverride('file_write', args);
  const { writeFileSafe } = await import('../src/agent/tools/bash.js');
  return writeFileSafe(args.path, args.content);
}

/** Exact-string-edit a host file as a durable step (shared host-tool execute). */
export async function fileEditStep(args: FileEditToolInput): Promise<string> {
  'use step';

  const { getRuntime } = await import('../src/runtime.js');
  const { hostToolOverride } = (await getRuntime()) as HostToolRuntime;
  if (hostToolOverride) return hostToolOverride('file_edit', args);
  const { editFileSafe } = await import('../src/agent/tools/bash.js');
  return editFileSafe(args.path, args.old_string, args.new_string, args.replace_all ?? false);
}

/** Write to the memory core as a durable step (shared memory execute). `ownerScope` gates the
 *  owner-only core files (USER.md, SUNNY.md; multiplayer-family D2): false refuses those edits,
 *  true (an owner-scoped run) permits them. A replay never re-applies (add appends). */
export async function memoryWriteStep(args: {
  file: string;
  action: 'add' | 'replace' | 'remove';
  content?: string;
  target?: string;
  ownerScope: boolean;
}): Promise<string> {
  'use step';

  const { getRuntime } = await import('../src/runtime.js');
  const { execMemoryWrite } = await import('../src/agent/tools/memory.js');
  const { config } = await getRuntime();
  const fileKey = args.file.trim().toUpperCase();
  if (!args.ownerScope && (fileKey === 'USER' || fileKey === 'SUNNY')) {
    return (
      `ERROR: editing ${fileKey}.md is restricted to the owner. ` +
      `Record durable facts about another person with file "people:<id>" instead.`
    );
  }
  const { file, action, content, target } = args;
  return execMemoryWrite(config, { file, action, content, target });
}

/** Read the shared task list as a durable step. */
export async function taskListStep(scope: TaskScope, input: TaskListInput): Promise<string> {
  'use step';

  const { getRuntime } = await import('../src/runtime.js');
  const { execTaskList } = await import('../src/agent/tools/tasks.js');
  return execTaskList(await getRuntime(), scope, input);
}

/** Create or update a task as a durable step (a replay never logs an update twice). */
export async function taskWriteStep(scope: TaskScope, input: TaskWriteInput): Promise<string> {
  'use step';

  const { getRuntime } = await import('../src/runtime.js');
  const { execTaskWrite } = await import('../src/agent/tools/tasks.js');
  return execTaskWrite(await getRuntime(), scope, input);
}

/** Read the list of apps built together as a durable step. */
export async function appListStep(who: string, input: AppListInput): Promise<string> {
  'use step';

  const { getRuntime } = await import('../src/runtime.js');
  const { execAppList } = await import('../src/agent/tools/apps.js');
  return execAppList(await getRuntime(), who, input);
}

/** Add, change or remove an app as a durable step. */
export async function appWriteStep(who: string, input: AppWriteInput): Promise<string> {
  'use step';

  const { getRuntime } = await import('../src/runtime.js');
  const { execAppWrite } = await import('../src/agent/tools/apps.js');
  return execAppWrite(await getRuntime(), who, input);
}

/** Search the web as a durable step. */
export async function webSearchStep(input: WebSearchInput): Promise<string> {
  'use step';

  const { getRuntime } = await import('../src/runtime.js');
  const { config, hostToolOverride } = (await getRuntime()) as HostToolRuntime;
  if (hostToolOverride) return hostToolOverride('web_search', input);
  const { execWebSearch, webDeps } = await import('../src/agent/tools/web.js');
  const { resolverFromEnv } = await import('../src/credentials/index.js');
  return execWebSearch(webDeps(config, resolverFromEnv()), input);
}

/** Read a public web page as a durable step. */
export async function webFetchStep(input: WebFetchInput): Promise<string> {
  'use step';

  const { getRuntime } = await import('../src/runtime.js');
  const { config, hostToolOverride } = (await getRuntime()) as HostToolRuntime;
  if (hostToolOverride) return hostToolOverride('web_fetch', input);
  const { execWebFetch, webDeps } = await import('../src/agent/tools/web.js');
  const { resolverFromEnv } = await import('../src/credentials/index.js');
  return execWebFetch(webDeps(config, resolverFromEnv()), input);
}

/** Read a memory topic doc as a durable step (shared memory execute). */
export async function readTopicStep(name: string): Promise<string> {
  'use step';

  const { getRuntime } = await import('../src/runtime.js');
  const { execReadTopic } = await import('../src/agent/tools/memory.js');
  const { config } = await getRuntime();
  return execReadTopic(config, name);
}

/** Search conversation history as a durable step (shared memory execute). */
export async function recallStep(query: string, limit?: number): Promise<string> {
  'use step';

  const { getRuntime } = await import('../src/runtime.js');
  const { execRecall } = await import('../src/agent/tools/memory.js');
  const { store, config } = await getRuntime();
  return execRecall(store, config, query, limit);
}

/** Deep-fetch one recalled message in full as a durable step (context-lifecycle recall v2). */
export async function recallExpandStep(messageId: string): Promise<string> {
  'use step';

  const { getRuntime } = await import('../src/runtime.js');
  const { execRecallExpand } = await import('../src/agent/tools/memory.js');
  const { store, config } = await getRuntime();
  return execRecallExpand(store, config, messageId);
}

/**
 * List the durable runs the caller can see (run-audiences Phase 3.2): active schedules they own
 * plus `threadId`'s running subagents. An owner-scoped caller sees ALL schedules; anyone else only
 * schedules whose audience subject is them. `'use step'` — pure read. Shared across profiles
 * (the conversation's `list_runs` and any run holding the `runs_read` grant).
 */
export async function listRunsStep(
  threadId: string,
  ownerScope: boolean,
  callerSubject: string,
): Promise<string> {
  'use step';

  const { getRuntime } = await import('../src/runtime.js');
  const { listSchedules, computeNextRun } = await import('../src/scheduler/index.js');
  const { listRunningLinks } = await import('../src/agent/delegation.js');
  const { subjectName, scheduleAudience } = await import('../src/agent/audience.js');
  const { db, config, fileSchedules } = await getRuntime();

  // File-defined schedules (builtin + standing) merge into the same view, tagged by
  // class (portability D6/D14). Their next-fire time is recomputed for display (the
  // live state is the scheduler's in-memory map, not a row).
  const scheds = [...fileSchedules.list(), ...(await listSchedules(db))];
  const visible = ownerScope
    ? scheds
    : scheds.filter((s) => subjectName(scheduleAudience(s), config) === callerSubject);
  const children = (await listRunningLinks(db)).filter((l) => l.parentThreadId === threadId);

  const lines: string[] = [];
  if (visible.length > 0) {
    lines.push('Schedules:');
    for (const s of visible) {
      const cls = 'fileClass' in s ? s.fileClass : null;
      const next = cls ? computeNextRun('cron', s.spec, new Date(), s.timezone) : s.nextRunAt;
      const note =
        cls === 'builtin'
          ? ' (system schedule; changed only by code deploy)'
          : cls === 'standing'
            ? ' (standing schedule; lives in state/schedules/)'
            : '';
      lines.push(
        `  ${s.id} [${cls ? `${cls} ` : ''}${s.kind} ${s.spec}]${s.label ? ` "${s.label}"` : ''} next ${next?.toISOString() ?? 'n/a'}: ${s.prompt.slice(0, 50)}${note}`,
      );
    }
  }
  if (children.length > 0) {
    lines.push('Subagents (working):');
    for (const l of children) lines.push(`  ${l.childThreadId} — ${l.task.slice(0, 50)}`);
  }
  return lines.length > 0 ? lines.join('\n') : '(no active runs)';
}

/** Credential-registry actions (list/discover/register) as a durable step. The resolver comes
 *  from env exactly like `bashStep`'s injection path, so "register" verifies against the SAME
 *  1Password client the bash `credentials` argument resolves through. Journaled — a replayed
 *  run never re-registers. */
export async function credentialManageStep(args: CredentialManageInput): Promise<string> {
  'use step';

  const { getRuntime } = await import('../src/runtime.js');
  const { execCredentialManage } = await import('../src/agent/tools/credentialManage.js');
  const { resolverFromEnv } = await import('../src/credentials/index.js');
  const { config } = await getRuntime();
  return execCredentialManage(config, resolverFromEnv() ?? undefined, args);
}

/** MCP-registry actions (add/probe/test/list/enable/disable/remove) as a durable step —
 *  `credential_manage`'s sibling. No consent driver: an OAuth authorization URL is returned
 *  in the result text for Sunny to relay. Journaled — a replayed run never re-adds. */
export async function mcpManageStep(args: McpManageInput): Promise<string> {
  'use step';

  const { getRuntime } = await import('../src/runtime.js');
  const { execMcpManage } = await import('../src/agent/tools/mcpManage.js');
  const { resolverFromEnv } = await import('../src/credentials/index.js');
  const { config } = await getRuntime();
  return execMcpManage(config, resolverFromEnv() ?? undefined, {}, args);
}

/** One MCP tool invocation as a durable step (connect → call → close on the host;
 *  mcp D-MCP6/7). Never throws — a flaky server degrades to an `ERROR …` result the model
 *  reads, instead of failing (and WDK-retrying) the run. Journaled — a replayed run
 *  never re-invokes a server tool. */
export async function mcpCallStep(
  server: string,
  toolName: string,
  input: unknown,
): Promise<unknown> {
  'use step';

  const { getRuntime } = await import('../src/runtime.js');
  const { callMcpTool } = await import('../src/mcp/turnTools.js');
  const { resolverFromEnv } = await import('../src/credentials/index.js');
  const { config } = await getRuntime();
  return callMcpTool(config, resolverFromEnv() ?? undefined, server, toolName, input);
}

/** Context `grantTools` needs beyond the grant list itself. */
export interface GrantToolsCtx {
  /** May this run edit the owner-only core files (USER.md/SUNNY.md)? Conversation turns pass
   *  `ownerPresent`; spawned runs inherit their creator's scope. */
  ownerScope: boolean;
  /** `list_runs` scoping (`runs_read`): the thread whose subagents are visible + the caller's
   *  canonical subject name. */
  runs?: { threadId: string; subject: string };
  /** Live MCP server tool defs discovered in the profile's setup step (`mcp` grant) — plain
   *  data, so it journals across the step boundary. */
  mcpTools?: McpToolDef[];
  /** Whose task list this run shares. Absent in a group: a list belongs to one person. */
  tasks?: TaskScope;
}

/**
 * The grant → tool-bundle mapping (run-audiences D-RA5) — ONE builder shared by every run
 * profile, so "what does grant X let a run do" can never drift between the conversation, a
 * subagent, and a scheduled run. Covers the profile-generic grants only; profile-specific verbs
 * (send_image, message, delegate_task, schedule_create, cancel_run) are registered by their
 * profiles with profile-local executes. Every execute is a journaled `'use step'`.
 */
export function grantTools(grants: Authority, ctx: GrantToolsCtx) {
  const has = (g: string) => grants.includes(g);
  const { tasks } = ctx;
  const who = tasks?.who;
  const taskSpecs = tasks?.who ? TASK_TOOL_SPECS : ANYONE_TASK_TOOL_SPECS;
  return {
    // Tasks are what Sunny remembers about open work, so they ride the memory grants.
    ...(has('memory_read') && tasks
      ? {
          task_list: tool({
            ...taskSpecs.task_list,
            execute: (input: TaskListInput) => taskListStep(tasks, input),
          }),
        }
      : {}),
    ...(has('memory_write') && tasks
      ? {
          task_write: tool({
            ...taskSpecs.task_write,
            execute: (input: TaskWriteInput) => taskWriteStep(tasks, input),
          }),
        }
      : {}),
    // What they've built together, for the same people as tasks.
    ...(has('memory_read') && who
      ? {
          app_list: tool({
            ...APP_TOOL_SPECS.app_list,
            execute: (input: AppListInput) => appListStep(who, input),
          }),
        }
      : {}),
    ...(has('memory_write') && who
      ? {
          app_write: tool({
            ...APP_TOOL_SPECS.app_write,
            execute: (input: AppWriteInput) => appWriteStep(who, input),
          }),
        }
      : {}),
    ...(has('memory_read')
      ? {
          read_topic: tool({
            ...MEMORY_TOOL_SPECS.read_topic,
            execute: ({ name }: { name: string }) => readTopicStep(name),
          }),
          recall_history: tool({
            ...MEMORY_TOOL_SPECS.recall_history,
            execute: ({ query, limit }: { query: string; limit?: number }) =>
              recallStep(query, limit),
          }),
          recall_expand: tool({
            ...MEMORY_TOOL_SPECS.recall_expand,
            execute: ({ messageId }: { messageId: string }) => recallExpandStep(messageId),
          }),
        }
      : {}),
    ...(has('memory_write')
      ? {
          memory_write: tool({
            ...MEMORY_TOOL_SPECS.memory_write,
            execute: (args: {
              file: string;
              action: 'add' | 'replace' | 'remove';
              content?: string;
              target?: string;
            }) => memoryWriteStep({ ...args, ownerScope: ctx.ownerScope }),
          }),
        }
      : {}),
    // The web without a shell: the one way out for people who have no bash.
    ...(has('web')
      ? {
          web_search: tool({
            ...WEB_TOOL_SPECS.web_search,
            execute: (input: WebSearchInput) => webSearchStep(input),
          }),
          web_fetch: tool({
            ...WEB_TOOL_SPECS.web_fetch,
            execute: (input: WebFetchInput) => webFetchStep(input),
          }),
        }
      : {}),
    ...(has('runs_read') && ctx.runs
      ? {
          list_runs: tool({
            ...RUNS_TOOL_SPECS.list_runs,
            execute: () => listRunsStep(ctx.runs!.threadId, ctx.ownerScope, ctx.runs!.subject),
          }),
        }
      : {}),
    ...(has('file_read')
      ? {
          file_read: tool({ ...BASH_TOOL_SPECS.file_read, execute: (a) => fileReadStep(a) }),
          // Self-vision rides file-reading (image-send-integrity): any run that can read
          // files can SEE a local image — file_read itself is text-only.
          view_image: tool({
            ...VIEW_IMAGE_SPEC,
            execute: ({ path }: { path: string }) => viewImageStep(path),
          }),
        }
      : {}),
    ...(has('bash')
      ? { bash: tool({ ...BASH_TOOL_SPECS.bash, execute: (a) => bashStep(a) }) }
      : {}),
    ...(has('file_write')
      ? {
          file_write: tool({ ...FILE_TOOL_SPECS.file_write, execute: (a) => fileWriteStep(a) }),
          file_edit: tool({ ...FILE_TOOL_SPECS.file_edit, execute: (a) => fileEditStep(a) }),
        }
      : {}),
    ...(has('credentials')
      ? {
          credential_manage: tool({
            ...CREDENTIAL_MANAGE_SPEC,
            execute: (args) => credentialManageStep(args),
          }),
        }
      : {}),
    ...(has('mcp')
      ? {
          mcp_manage: tool({ ...MCP_MANAGE_SPEC, execute: (args) => mcpManageStep(args) }),
          // Live MCP server tools (mcp D-MCP6/7), namespaced `<server>__<tool>` to avoid
          // clobbering native tools; the schema is the server's own JSON Schema; results are
          // untrusted content.
          ...Object.fromEntries(
            (ctx.mcpTools ?? []).map((d) => [
              `${d.server}__${d.name}`,
              tool({
                description: d.description,
                inputSchema: jsonSchema<Record<string, unknown>>(d.inputSchema),
                execute: (args) => mcpCallStep(d.server, d.name, args),
              }),
            ]),
          ),
        }
      : {}),
  };
}
