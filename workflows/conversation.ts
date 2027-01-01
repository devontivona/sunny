import type { LanguageModelUsage, ModelMessage, SystemModelMessage } from '../src/agent/aiTypes.js';
import { tool } from '@ai-sdk/provider-utils';
import type { SharedV4ProviderOptions } from '@ai-sdk/provider';
import type { MockResponseDescriptor } from '../src/agent/mockModel.js';
import { buildTurnModel } from '../src/agent/turnModel.js';
import {
  MEMBER_SEND_IMAGE_SPEC,
  SEND_IMAGE_SPEC,
  type SendImageOutput,
} from '../src/agent/tools/sendImageSpec.js';
import { MEMBER_SEND_VIDEO_SPEC, SEND_VIDEO_SPEC } from '../src/agent/tools/sendVideoSpec.js';
import { WAIT_SPEC } from '../src/agent/tools/waitSpec.js';
import { SET_NAME_SPEC } from '../src/agent/tools/setNameSpec.js';
import { MEMBER_MESSAGE_SPEC, MESSAGE_SPEC } from '../src/agent/tools/messageSpec.js';
import { RUNS_TOOL_SPECS, scheduleToolSpecs } from '../src/agent/tools/scheduleSpecs.js';
import type { McpToolDef } from '../src/mcp/turnTools.js';
import { DELEGATE_TASK_SPEC, type ChildModelName } from '../src/agent/tools/delegationSpecs.js';
import {
  OAUTH_CALLBACK_SPEC,
  type OauthCallbackInput,
} from '../src/agent/tools/oauthCallbackSpec.js';
import { MAX_CONCURRENT_CHILDREN } from '../src/agent/limits.js';
import type { AccountRole } from '../src/accounts/directory.js';
import type { RunRef } from '../src/accounts/scope.js';
import {
  GROUP_AUTHORITY,
  authorityOf,
  parseAudienceRef,
  type Authority,
} from '../src/agent/audience.js';
import type { ChildToolset } from './subagent.js';
import { isGroupThreadId, triggerForThread } from '../src/gateway/threadId.js';
import {
  assistantUIMessageFromResponse,
  buildTurnRecord,
  classifyTextDelivery,
  extractFinalText,
  extractInterimText,
  extractToolResultText,
  translatorPart,
  unsentPart,
  usageOf,
  type Delivery,
} from '../src/agent/delivery.js';
import { finalizeSpeech } from '../src/agent/voice.js';
import {
  deliver,
  grantTools,
  loadSteersStep,
  streamAgent,
  type SpokenText,
  type StreamAgentOpts,
} from './runShell.js';

/**
 * Tier-1 durable conversational turn (durable-main-loop). ONE run = ONE turn (design D1,
 * revised from keep-alive after live debugging): each turn is its own durable WDK run, so it
 * streams + completes exactly like a Tier-2 job and reuses the same dashboard live-pane path.
 * The gateway (`DurableTurnRouter`) provides per-thread serialization + starts a fresh run
 * for the next turn (replacing the keep-alive hook, which caused the turns-2+ parking bug and
 * didn't map onto the per-run live pane).
 *
 * Correctness model (the store is the source of truth):
 * - The gateway persists every inbound on arrival (dedup), then ensures a turn-run is
 *   processing the thread; it re-checks for unanswered inbound after each run and starts the
 *   next turn-run, so a thread's turns are strictly serialized.
 * - This run reads the recent window, replies, and marks exactly the user messages it
 *   answered (the window + any steers folded mid-turn) via `processedAt`. If there's nothing
 *   unanswered (e.g. a steer already folded by the prior turn), it is a no-op.
 * - Mid-turn steering (R12): `prepareStep` reads newly-arrived messages from the store in a
 *   `'use step'` (`loadSteers`) and folds them into this turn's next model step — no second
 *   stream consumer, deterministic on replay. Every side effect (send, recovery, persist,
 *   mark) is a `'use step'`, so a crash resumes from the last step and never re-sends (D2).
 */
export interface ConversationInput {
  threadId: string;
}

interface TurnSetup {
  instructions: SystemModelMessage;
  modelId: string;
  providerOptions: SharedV4ProviderOptions;
  /** Whether mid-turn text is sent as written (config.speechMode). Journaled, like the rest. */
  speechMode: 'direct' | 'narrated';
  /** Progress-translator cadence (config.translatorEveryNSteps). Journaled here so
   *  the body never reads config. */
  translatorEveryNSteps: number;
  /** Whose conversation this is; null in a group. */
  accountId?: string | null;
  role?: AccountRole;
  /** What to call them (everyone, in a group). */
  subjectName?: string;
  /** Their timezone: schedules are evaluated in it, and the tool descriptions name it. */
  timezone: string;
  /** Only on turns started before accounts existed, all of which were owners'. */
  ownerName?: string;
  /** Mock model responses set by a workflow test (plain serializable data), read in the step
   *  and used by the body to build a mock; undefined in production. */
  testModelResponses?: MockResponseDescriptor[];
  /** Enabled MCP servers' tool definitions (mcp D-MCP6/7), discovered in the setup step —
   *  plain data (name/description/JSON Schema), so it journals across the boundary. Only
   *  populated for an owner's private chat; the body builds dynamic tools whose
   *  execute is the journaled per-call `mcpCallStep`. */
  mcpTools?: McpToolDef[];
}

interface PendingTurn {
  messages: ModelMessage[];
  windowUserIds: string[];
  hasUnanswered: boolean;
  /** This turn only says hello to someone new, under this id. */
  hello?: string;
}

export async function runConversation(input: ConversationInput): Promise<void> {
  'use workflow';

  const { threadId } = input;
  const isGroup = isGroupThreadId(threadId);

  const setup = await setupTurn(threadId, isGroup);
  const subject = setup.subjectName ?? setup.ownerName ?? 'them';
  const ref: RunRef = { threadId, ...(setup.accountId ? { accountId: setup.accountId } : {}) };

  const pending = await loadPending(threadId, isGroup, subject);
  if (!pending.hasUnanswered || pending.messages.length === 0) return; // nothing to answer

  // The conversation is a STEERABLE run (R12 double-text): `streamAgent` folds any message that
  // landed mid-turn via `loadSteers` in `prepareStep`, excluding the window the prompt was built
  // from plus steers already folded — so only genuinely new arrivals come back. The telemetry-off
  // + writable + step-limit wiring lives in `streamAgent` (shared by every profile). `foldedIds`
  // (the steers this turn absorbed) and `usage` come back so we can mark + record exactly them.
  // Under `speechMode: 'direct'` the text written alongside tool calls is sent as it is written;
  // under `narrated` it stays hidden and a translator relays occasional updates instead, as ONE
  // memoized step per update (`relayProgressStep`), so a replay never re-relays.
  const direct = setup.speechMode === 'direct';
  const agentOpts: StreamAgentOpts = {
    // `observe` gives the turn exactly-once generation spans in Langfuse (session = thread).
    model: buildTurnModel(
      setup.modelId,
      setup.testModelResponses,
      {
        functionId: 'agent-turn',
        sessionId: threadId,
      },
      { trigger: triggerForThread(threadId) },
      { kind: 'chat', threadId },
    ),
    instructions: setup.instructions,
    tools: buildTools({
      threadId,
      ref,
      isGroup,
      // Each step checks the account's role again, so this only decides what is offered.
      role: setup.role ?? 'owner',
      timezone: setup.timezone,
      mcpTools: setup.mcpTools,
    }),
    providerOptions: setup.providerOptions,
    messages: pending.messages,
    // So that a hello is exactly one message.
    ...(pending.hello ? { toolChoice: 'none' as const } : {}),
    steering: {
      inboxThreadId: threadId,
      isGroup,
      baseExcludeIds: pending.windowUserIds,
    },
    ...(direct
      ? { speak: (text: string) => speakStep(threadId, text) }
      : {
          translator: {
            everyNSteps: setup.translatorEveryNSteps,
            relay: (
              interim: string,
              recentUpdates: string[],
              stepNumber: number,
              stepsSinceUpdate: number,
            ) =>
              relayProgressStep(
                threadId,
                subject,
                interim,
                recentUpdates,
                stepNumber,
                stepsSinceUpdate,
              ),
          },
        }),
  };
  const first = await streamAgent(agentOpts);
  let { result, usage, foldedIds, spoken } = first;
  let steps = first.result.steps;

  // A turn that did work for a person must not end without telling them (2026-12-30: events were
  // logged, then the turn ended on `<no-reply/>` and nobody was told). Ask once more, with the
  // work still in context. Silence stays available: this is a check, not a forced reply.
  if (
    direct &&
    !pending.hello &&
    endedWithoutClosing(steps) &&
    (await askedByPersonStep(threadId, [...pending.windowUserIds, ...foldedIds]))
  ) {
    const second = await streamAgent({
      ...agentOpts,
      live: false, // the first pass already closed the run's stream
      messages: [
        // The returned history leads with the system prompt; `instructions` re-adds it.
        ...result.messages.filter((m) => m.role !== 'system'),
        { role: 'user', content: closingNotice(subject, spoken) },
      ],
      steering: {
        ...agentOpts.steering!,
        baseExcludeIds: [...pending.windowUserIds, ...foldedIds],
      },
    });
    // Drop the first pass's empty or silent ending: the second pass's ending replaces it.
    const kept = steps.slice(0, -1);
    steps = [...kept, ...second.result.steps];
    spoken = [...spoken, ...second.spoken.map((s) => ({ ...s, step: s.step + kept.length }))];
    foldedIds = [...foldedIds, ...second.foldedIds];
    usage = addUsage(usage, second.usage);
    result = second.result;
  }

  // They wrote while the hello was being written: start over, so one reply does both.
  if (pending.hello) {
    const typed = await loadSteersStep(threadId, pending.windowUserIds, isGroup);
    if (typed.ids.length > 0) return;
  }

  const answered = await finalizeTurn({
    threadId,
    subject,
    setup,
    finishReason: steps.at(-1)?.finishReason,
    // ONLY the messages generated by THIS turn. `result.messages` is the FULL conversation
    // (input window + generated + folded steers), so feeding it to `assistantUIMessageFromResponse`
    // re-merges every prior assistant turn already in the window into the new row — which compounds
    // each turn and reintroduces earlier `tool_use` ids. Anthropic then rejects the whole prompt
    // ("`tool_use` ids must be unique") on every later turn, poisoning the thread into an infinite
    // retry storm. We rebuild generated-only from `result.steps[].content` (each step's freshly
    // generated text + tool-call parts — no input), paired with the run's `tool`-role messages so
    // each tool part keeps its real output. (WorkflowAgent leaves `step.response.messages`/
    // `step.toolResults` as empty stubs — see @ai-sdk/workflow dist — so those can't be used.)
    messages: [
      ...steps.map(
        (s, i) =>
          ({
            role: 'assistant',
            content: direct && !isEnding(steps, i) ? asSpoken(s.content, i, spoken) : s.content,
          }) as ModelMessage,
      ),
      ...result.messages.filter((m) => m.role === 'tool'),
    ],
    steps: steps.length,
    usage,
    priorMessages: pending.messages,
    translatorUpdates: first.translatorUpdates,
    spoken,
    hello: pending.hello,
  });
  // Only mark answered when the turn actually produced a deliverable outcome (a reply, a
  // delivered backstop, deliberate silence, or tool work). A turn that delivered nothing
  // (no assistant output, or a failed backstop; R9b/R9c) leaves the inbound unanswered so the
  // router re-runs it, rather than silently consuming it with no reply.
  if (answered) {
    // Mark the window AND every steer folded this turn, so a folded message isn't re-answered
    // as a redundant next turn-run.
    await markAnswered(threadId, [...pending.windowUserIds, ...foldedIds]);
  } else {
    await noteUnanswered(threadId);
  }
}

type TurnSteps = Awaited<ReturnType<typeof streamAgent>>['result']['steps'];

/** Whether step `i` is the text the turn ended on, rather than text written alongside tools. */
function isEnding(steps: TurnSteps, i: number): boolean {
  return i === steps.length - 1 && steps[i]!.finishReason !== 'tool-calls';
}

/** The turn used tools, then stopped with nothing to deliver (a silence sentinel, or no text). A
 *  step-limit or error ending is not this: the recovery backstop owns those. */
function endedWithoutClosing(steps: TurnSteps): boolean {
  const last = steps.at(-1);
  if (!last || !['stop', 'length'].includes(last.finishReason)) return false;
  if (!steps.some((s) => s.content.some((p) => p.type === 'tool-call'))) return false;
  const text = last.content.map((p) => (p.type === 'text' ? p.text : '')).join('');
  return !finalizeSpeech(text, 'speaker').final.trim();
}

function closingNotice(subject: string, spoken: SpokenText[]): string {
  const heard = spoken.filter((s) => s.sent).map((s) => `- ${s.text}`);
  return (
    `[DELIVERY NOTICE: you used tools for this message, then ended without a closing message. ` +
    (heard.length > 0
      ? `All ${subject} has received this turn is:\n${heard.join('\n')}\n`
      : `${subject} has received NOTHING this turn. `) +
    `They cannot see your tool calls or results. Write the message that tells them the outcome ` +
    `now; do not redo the work or mention this notice. Reply <no-reply/> only if there is truly ` +
    `nothing they would want to know.]`
  );
}

/** A mid-turn step's content with its text replaced by what was sent (nothing, if nothing was). */
function asSpoken(
  content: TurnSteps[number]['content'],
  step: number,
  spoken: SpokenText[],
): unknown[] {
  const said = spoken.find((s) => s.step === step && s.sent);
  return [
    ...(said ? [{ type: 'text', text: said.text }] : []),
    ...content.filter((p) => p.type !== 'text'),
  ];
}

/** Total usage across a turn's two passes. */
function addUsage(
  a: LanguageModelUsage | undefined,
  b: LanguageModelUsage | undefined,
): LanguageModelUsage | undefined {
  if (!a || !b) return a ?? b;
  const sum = (x?: number, y?: number) =>
    x == null && y == null ? undefined : (x ?? 0) + (y ?? 0);
  const [ai, bi] = [a.inputTokenDetails, b.inputTokenDetails];
  return {
    ...a,
    inputTokens: sum(a.inputTokens, b.inputTokens),
    outputTokens: sum(a.outputTokens, b.outputTokens),
    totalTokens: sum(a.totalTokens, b.totalTokens),
    inputTokenDetails: {
      noCacheTokens: sum(ai?.noCacheTokens, bi?.noCacheTokens),
      cacheReadTokens: sum(ai?.cacheReadTokens, bi?.cacheReadTokens),
      cacheWriteTokens: sum(ai?.cacheWriteTokens, bi?.cacheWriteTokens),
    },
  };
}

/** Deliver the turn's reply and persist one row per turn (text-as-reply, PR #31; D-MG9).
 *  The FINAL text (after the last tool call) IS the reply, delivered here as blank-line
 *  bubbles via the memoized send step; a final containing `<no-reply/>` is deliberate silence;
 *  interim narration is the translator's source material; an empty final with narration is
 *  an ABNORMAL turn end (step limit / length / error finish) that the backstop composes a
 *  status message from. Relayed translator updates persist as `data-translator` parts.
 *  Every side effect is a durable step. */
async function finalizeTurn(args: {
  threadId: string;
  subject: string;
  setup: TurnSetup;
  /** The agent's response messages (D-MG9: rebuilds the turn's assistant UIMessage in v7). */
  messages: ModelMessage[];
  steps: number;
  usage: LanguageModelUsage | undefined;
  priorMessages: ModelMessage[];
  /** The last step's finish reason (`result.finishReason`) — distinguishes a deliberate stop
   *  from an abnormal end (step-limit/length/error) when nothing was delivered (R9a). */
  finishReason?: string;
  /** The progress updates the translator relayed this turn (text mode; already delivered). */
  translatorUpdates: { text: string; step: number }[];
  /** Text already sent mid-turn (`speechMode: 'direct'`; already delivered). */
  spoken: SpokenText[];
  /** Send the reply at most once, under this id. Silence is then not an answer. */
  hello?: string;
}): Promise<boolean> {
  const { threadId, subject, setup, priorMessages, hello } = args;
  const sendAs = hello ? { id: hello } : undefined;
  // Relayed translator updates persist at their TRUE chronological position: an update
  // triggered at step N was texted before step N generated, so its `data-translator` part
  // is inserted before that step's parts (2026-07-05: the old post-hoc "after the last
  // tool call" placement rendered updates out of order in the dashboard trajectory).
  const inserted = new Set<number>();
  const assistant = assistantUIMessageFromResponse(args.messages, (stepIndex) => {
    const ups = args.translatorUpdates.filter((u) => u.step === stepIndex);
    if (ups.length > 0) inserted.add(stepIndex);
    const unsent = args.spoken.filter((s) => s.step === stepIndex && !s.sent);
    return [
      ...ups.map((u) => translatorPart(u.text, u.step)),
      ...unsent.map((s) => unsentPart(s.text)),
    ];
  });
  // No assistant message at all (R9c): the turn produced nothing to deliver, persist, or
  // classify. Report "not answered" so the caller does NOT mark the inbound processed — leaving
  // it for a re-run rather than silently consuming it with no reply.
  if (!assistant) return false;

  // Drop private `reasoning` (extended-thinking) parts before persisting (D-MG8): they are
  // never delivered, must not be re-sent as history (Anthropic rejects it — see
  // `stripReasoning` in turn.ts), and shouldn't be stored or shown on the dashboard. Keeps
  // the durable turn record consistent with the in-process loop's.
  let parts = assistant.parts.filter((p) => p.type !== 'reasoning') as typeof assistant.parts;
  let recovered = false;

  const interim = extractInterimText(parts);
  // Silence is the <no-reply/> sentinel reply, parsed by the shared voice layer (speaker
  // lane); the raw text (sentinel included) still persists in the row, so history carries
  // the exact silence precedent.
  const speech = finalizeSpeech(extractFinalText(parts), 'speaker');
  let finalText = speech.final;
  let delivered: Delivery = classifyTextDelivery(
    finalText,
    interim,
    speech.sentinel,
    args.finishReason,
  );
  // Whether the user actually received something this turn (a reply, or a delivered backstop).
  let sent = false;
  // Whether the backstop was attempted but produced nothing — a fallback miss that must NOT be
  // silently marked answered (R9b).
  let backstopFailed = false;

  if (delivered === 'text') {
    // One message per reply (2026-07-05: bubble-splitting on blank lines was too noisy —
    // a multi-paragraph reply arrives as a single text).
    await deliver(chatAudience(threadId), finalText, undefined, sendAs);
    sent = true;
  } else if (delivered === 'fallback_text') {
    // Abnormal turn end: the turn narrated work but never wrote the reply (step limit,
    // length cap, or an error finish — a deliberate turn always ends on reply text or the
    // silence sentinel). The backstop composes an honest status from the narration ('said'
    // labeling — prior turns' text WAS delivered speech). Marked recovered regardless of
    // outcome (the dashboard [R] / Activity "Backstop" signal).
    recovered = true;
    const recoveryText = await recoverDelivery(threadId, subject, priorMessages, interim);
    if (recoveryText) {
      await deliver(chatAudience(threadId), recoveryText, undefined, sendAs);
      // Recorded as a PLAIN TEXT part — never a synthetic tool part (tool_use id hygiene).
      // Replayed as history it reads as the turn's final reply text, so the persisted
      // precedent reinforces the correct shape (the PR #30 self-reinforcement argument).
      parts = [...parts, { type: 'text', text: recoveryText } as (typeof parts)[number]];
      finalText = recoveryText;
      delivered = 'text';
      sent = true;
    } else {
      backstopFailed = true;
    }
  }

  // A silent ending after mid-turn text isn't a silent turn: the person did hear from Sunny.
  if (delivered === 'silence' && args.spoken.some((s) => s.sent)) delivered = 'text';

  // Safety net: an update whose trigger step never generated (a run cut off mid-step)
  // has no insertion point above — append it so the record never drops a delivered text.
  const leftovers = args.translatorUpdates.filter((u) => !inserted.has(u.step));
  if (leftovers.length > 0) {
    parts = [...parts, ...leftovers.map((u) => translatorPart(u.text, u.step))] as typeof parts;
  }

  // Projection v2 (context-lifecycle): spoken text FIRST (delivery-failure matching +
  // dashboard previews read the head), then a sanity-bounded, binary-stripped extract of
  // this turn's tool-result text — so facts the turn READ are findable by recall. Recall
  // displays snippets (never whole rows), so the extra bulk never pastes into context.
  const toolExtract = extractToolResultText(args.messages);
  const projection = [
    interim,
    ...args.translatorUpdates.map((u) => u.text),
    finalText,
    toolExtract ? `[tool results]\n${toolExtract}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  if (parts.length > 0) {
    const usage = args.usage
      ? usageOf(args.usage)
      : { in: null, out: null, cached: null, cacheWrite: null };
    const record = buildTurnRecord(assistant, parts, {
      model: setup.modelId,
      usage,
      delivered,
      recovered,
      steps: args.steps,
      ...(setup.speechMode === 'direct' ? { speech: 'direct' as const } : {}),
    });
    await appendTurnStep(threadId, record, projection);
  }

  // Whether the inbound is safely answered (→ the caller marks it processed). A turn that
  // delivered nothing must NOT be silently consumed (R9b/R9c): it stays unanswered for a re-run.
  //  - sent (a reply or a delivered backstop) → answered.
  //  - deliberate silence (the <no-reply/> sentinel) → answered (a real decision was made).
  //  - a failed backstop → NOT answered, even if the turn did tool work (no reply reached the user).
  //  - tool activity but no text/sentinel (e.g. an image sent via a tool) → answered (work landed).
  //  - nothing deliverable at all → NOT answered.
  if (sent || (speech.sentinel && !hello)) return true;
  if (backstopFailed) return false;
  if (parts.some((p) => p.type.startsWith('tool-'))) return true;
  return false;
}

/** A conversation turn's authority (run-audiences D-RA5), from whose conversation it is: the exact
 *  spawn-derivation root for schedules and subagents. A group of owners holds memory only. */
export function conversationAuthority(isGroup: boolean, role: AccountRole): Authority {
  return isGroup ? GROUP_AUTHORITY : authorityOf(role);
}

/** Tools for a durable conversational turn (D6). Grant-mapped tools (memory, host, registries,
 *  live MCP) come from the shared `grantTools` builder driven by the turn's authority; the
 *  conversation-specific verbs (send_image, message, delegate_task, schedule_create, cancel_run)
 *  are registered here with turn-local executes, gated by the same authority. Every side-effecting
 *  `execute` is a `'use step'` so a replay never re-applies it (and a delivered bubble never
 *  re-sends), and every one that touches something private looks the account up again from `ref`. */
export function buildTools(ctx: {
  threadId: string;
  ref: RunRef;
  isGroup: boolean;
  role: AccountRole;
  timezone: string;
  mcpTools?: McpToolDef[];
}) {
  const { threadId, ref, isGroup, role, timezone, mcpTools } = ctx;
  const owner = role === 'owner';
  const scheduleSpecs = scheduleToolSpecs(timezone, role);
  const authority = conversationAuthority(isGroup, role);
  const has = (g: string) => authority.includes(g);
  return {
    // The reply IS the final text (delivered in finalizeTurn); silence is the <no-reply/>
    // sentinel reply (no tool — silence-by-text goes WITH the trained end-with-text prior;
    // see NO_REPLY_SENTINEL). send_image is the one outbound-media verb.
    send_image: tool({
      ...(owner ? SEND_IMAGE_SPEC : MEMBER_SEND_IMAGE_SPEC),
      // Params typed explicitly: with `toModelOutput` in the spec, tool()'s overload
      // inference can no longer derive them from the zod schema.
      execute: async ({ pathOrUrl, caption }: { pathOrUrl: string; caption?: string }) => {
        // Speech through the bus (audience collapse): required media — an undeliverable
        // image aborts the whole send (image-send-integrity); the outcome step builds the
        // model-facing result (incl. the self-vision preview) from the journaled SendResult.
        const result = await deliver(
          chatAudience(threadId),
          { text: caption ?? '', attachment: { pathOrUrl, required: true } },
          undefined,
          { actor: ref },
        );
        return imageOutcomeStep(result, !owner);
      },
    }),
    ...(threadId.startsWith('app:')
      ? {
          send_video: tool({
            ...(owner ? SEND_VIDEO_SPEC : MEMBER_SEND_VIDEO_SPEC),
            execute: async ({ pathOrUrl, caption }: { pathOrUrl: string; caption?: string }) => {
              const result = await deliver(
                chatAudience(threadId),
                { text: caption ?? '', attachment: { pathOrUrl, required: true } },
                undefined,
                { actor: ref },
              );
              const path = result?.media && 'path' in result.media ? result.media.path : null;
              if (!path)
                return `VIDEO NOT SENT: ${result?.mediaError ?? 'unknown error'}. Nothing was delivered.`;
              return owner
                ? `Video delivered (saved at ${path}).`
                : `Video delivered, as media:${path.split('/').pop()}.`;
            },
          }),
        }
      : {}),
    // view_image (self-vision, image-send-integrity) is NOT registered here: it rides the
    // `file_read` grant in `grantTools` — every run that can read files can see images.
    // In-turn wait (multipart-coalesce, model-level half): the model pauses when the latest
    // message references content that hasn't arrived ("put this on my calendar" + the link
    // still being pasted); whatever lands during the sleep folds into the NEXT step via the
    // standard steering fold (text AND media). Flow control, not privilege — every
    // conversation thread gets it, groups included.
    wait: tool({
      ...WAIT_SPEC,
      execute: ({ seconds }) => waitStep(seconds),
    }),
    // Grant-mapped tools (memory / runs_read / host / credentials / mcp + live MCP server
    // tools). Live MCP defs are discovered in `setupTurn` for an owner's private chat only.
    ...grantTools(authority, {
      ref,
      role,
      runsThreadId: isGroup ? null : threadId,
      mcpTools,
      ...(isGroup ? {} : { tasks: { unattended: false } }),
    }),
    ...(!owner && !isGroup
      ? {
          set_name: tool({ ...SET_NAME_SPEC, execute: ({ name }) => setNameStep(name, ref) }),
        }
      : {}),
    // Delegation (durable-subagents): spawn an isolated child that reports back, and steer one
    // that is still working. Non-blocking — a child's report arrives as a later inbound the
    // router folds into a fresh turn (D-DS2/3/4). Owners only: a child acts with host reach.
    ...(has('delegate')
      ? {
          delegate_task: tool({
            ...DELEGATE_TASK_SPEC,
            execute: ({ task, label, toolset, model }) =>
              delegateStep(threadId, authority, { task, label, toolset, model }, ref),
          }),
        }
      : {}),
    // One addressed messaging verb over the delivery bus (D-RA15): reach someone in a family with
    // this person (→ their own conversation) OR steer one of your running subagents (→ its
    // detached inbox). AUDIENCE-axis, not a grant; kept out of groups.
    ...(isGroup
      ? {}
      : {
          message: tool({
            ...(owner ? MESSAGE_SPEC : MEMBER_MESSAGE_SPEC),
            execute: ({
              recipient,
              text,
              image,
            }: {
              recipient: string;
              text: string;
              image?: string;
            }) => relayToPerson(threadId, recipient, text, image, ref),
          }),
        }),
    // Public OAuth-redirect hosting (callback-hosting spec): mints live endpoints on Sunny's
    // public domain and its captured params flow back into this thread, so it goes with
    // credentials. The capture wakes this thread via the standard inter-run inbox append.
    ...(has('credentials')
      ? {
          oauth_callback: tool({
            ...OAUTH_CALLBACK_SPEC,
            execute: (args: OauthCallbackInput) => oauthCallbackStep(threadId, args, ref),
          }),
        }
      : {}),
    // Self-scheduling (scheduling D-SC3; run-audiences Phase 1a) + run cancellation
    // (run-audiences Phase 3.2). A fired run acts for this account, whoever hears about it.
    ...(has('schedule')
      ? {
          schedule_create: tool({
            ...scheduleSpecs.schedule_create,
            execute: (args: ScheduleCreateArgs) => scheduleCreateStep(threadId, args, ref),
          }),
          cancel_run: tool({
            ...RUNS_TOOL_SPECS.cancel_run,
            execute: ({ id }) => cancelRunStep(id, threadId, ref),
          }),
        }
      : {}),
  };
}

// --- durable steps (run in real Node; dynamic-import runtime modules like the Tier-2
//     workflows do, so the sandboxed orchestration above stays Node-free) -------------

/**
 * Build the turn's instructions + model config once, in a step, so the byte-stable cached
 * prefix (D-PS4) stays consistent across replays. Uses the SHARED assembler so the durable
 * path's system prefix is byte-identical to the in-process loop's — `DurableAgent` honors
 * `cacheControl` on the `SystemModelMessage`, so prompt-cache behavior is preserved (5.6).
 */
async function setupTurn(threadId: string, isGroup: boolean): Promise<TurnSetup> {
  'use step';

  const { getRuntime } = await import('../src/runtime.js');
  const { assembleTurnInstructions } = await import('../src/agent/instructions.js');
  const { anthropicProviderOptions } = await import('../src/agent/model.js');
  const { testModelResponses } = await import('../src/agent/turnModel.js');
  const { promptInputs } = await import('../src/agent/instructions.js');
  const { configFor } = await import('../src/accounts/directory.js');
  const { scopeOf } = await import('../src/accounts/scope.js');
  const { config, db, gateway } = await getRuntime();

  // Whose conversation this is comes from the thread, never from who spoke in it lately. Throws
  // for a thread that is nobody's: the turn fails and nothing is read or said.
  const scope = await scopeOf({ db, config }, { threadId });
  const account = scope.kind === 'account' ? scope.account : null;
  if (!account !== isGroup) throw new Error(`conversation ${threadId} does not match its people`);
  const inputs = await promptInputs(db, config, scope);
  const role = inputs.who.role;

  // Live MCP tool discovery (mcp D-MCP6/7), from the servers this account may use.
  // Runs INSIDE this journaled step, so the defs are plain data the body rebuilds tools
  // from identically on every replay. Connect failures degrade to a notice (once
  // per server) and never fail the turn.
  let mcpTools: TurnSetup['mcpTools'];
  if (account?.role === 'owner') {
    const { discoverMcpToolDefs } = await import('../src/mcp/turnTools.js');
    const { resolverFromEnv } = await import('../src/credentials/index.js');
    const { logger } = await import('../src/logger.js');
    const own = configFor(config, account);
    mcpTools = await discoverMcpToolDefs(own, resolverFromEnv() ?? undefined, (text) => {
      void gateway.send(threadId, { text }).catch((err) => {
        logger('conversation').warn('mcp owner notice failed', { threadId, err: String(err) });
      });
    });
  }

  return {
    instructions: assembleTurnInstructions(config, inputs),
    modelId: config.modelId,
    providerOptions: anthropicProviderOptions(config, config.conversationEffort),
    speechMode: config.speechMode,
    translatorEveryNSteps: config.translatorEveryNSteps,
    accountId: account?.id ?? null,
    role,
    subjectName: inputs.who.name,
    timezone: account?.timezone ?? config.timezone,
    // Read here (in the step, where a test's globalThis override is visible) and threaded to
    // the body to build a mock; undefined in production. Keyed per-thread (persists until the
    // route clears it), so a scripted reply reliably drives this thread's turns and never leaks
    // onto a real thread. Journaled by this step, so replays reuse it.
    testModelResponses: testModelResponses(threadId),
    mcpTools,
  };
}

/**
 * Read the thread's recent window as model messages (D-MG9), plus the window's user-message
 * ids and whether any inbound is still unanswered (the idempotency gate). Reads media from
 * disk, so it must be a step.
 *
 * Compaction overlay (context-lifecycle): when the thread has a compaction summary, the
 * window rows are already the post-watermark tail (`recentWindow` is watermark-aware) and
 * the summary is PREPENDED here as a directly-built `ModelMessage` — never a synthetic
 * store row, which would acquire group
 * speaker prefixes, and complicate R6/steering exclusion. The summary carries no message
 * ids, so `windowUserIds` (R6) still derives exclusively from real rows. Provider cache
 * breakpoints go on the summary (stable between dreams) and the window tail (stable within
 * a turn's steps), alongside the existing system-prompt breakpoint.
 */
async function loadPending(
  threadId: string,
  isGroup: boolean,
  subject: string,
): Promise<PendingTurn> {
  'use step';

  const { getRuntime } = await import('../src/runtime.js');
  const { toModelMessages, trimTrailingNonUser } = await import('../src/agent/turn.js');
  const { openTasks, openTasksNote, taskPerson } = await import('../src/tasks/index.js');
  const { accountOfThread } = await import('../src/accounts/threads.js');
  const { fileNamer } = await import('../src/app-channel/ownership.js');
  const { clockNote } = await import('../src/agent/instructions.js');
  const { settleHello, welcomeContext } = await import('../src/accounts/welcome.js');
  const runtime = await getRuntime();
  const { store, config, db } = runtime;
  const account = isGroup ? null : await accountOfThread(db, config, threadId);
  if (!isGroup && !account) return { messages: [], windowUserIds: [], hasUnanswered: false };
  if (account?.role === 'member') await settleHello(db, store, account.id);
  const window = await store.recentWindow(threadId);
  // Derive the mark-answered id set from the SAME window snapshot the prompt was built from
  // (R6). A second `windowUserIds` query is a separate DB read: a message inserted in the gap
  // could land in that query but NOT in the prompt window — then it would be excluded from
  // steering (in baseExcludeIds) AND stamped answered by `markAnswered`, silently dropped
  // without ever being seen. Deriving from `window` guarantees a message not in the prompt can
  // never be marked answered; a gap arrival stays unprocessed and is picked up next turn.
  const windowUserIds = window.filter((m) => m.role === 'user').map((m) => m.messageId);
  let hello: string | undefined;
  let messages = trimTrailingNonUser(
    await toModelMessages(window, isGroup, {
      // Read-time rendering of persisted translator updates (text-delivery Phase 3):
      // 'attributed' shows the model what the user already heard; 'excluded' strips them.
      speechMode: config.speechMode,
      translatorHistory: config.translatorHistory,
      translatorSubject: subject,
      fileName: await fileNamer(runtime, { threadId }),
    }),
  );
  if (messages.length > 0) {
    const compaction = await store.latestCompaction(threadId);
    if (compaction) {
      messages = [summaryMessage(compaction.summary, compaction.boundaryCreatedAt), ...messages];
    }
    messages = markHistoryBreakpoints(messages);
    // After the breakpoints: this note is never stored, so next turn's prefix still matches.
    const person = account && taskPerson(account);
    const note = person && openTasksNote(person.name, await openTasks(db, person.key));
    if (note) messages.push({ role: 'user', content: note });
    if (account?.role === 'member')
      messages.push({ role: 'user', content: clockNote(account.timezone) });
    const welcome = account && (await welcomeContext(db, config, store, account, windowUserIds));
    if (welcome) messages.push({ role: 'user', content: welcome.note });
    hello = welcome?.hello;
  }
  const hasUnanswered = await store.hasUnansweredInbound(threadId);
  return { messages, windowUserIds, hasUnanswered, ...(hello ? { hello } : {}) };
}

/**
 * Prompt-cache breakpoints over the history window (Anthropic caps a request at 4: system +
 * these two + the moving in-turn breakpoint in runShell).
 *
 * - Window TAIL: the prefix a multi-step turn re-reads at cached price, and the entry the NEXT
 *   turn reads back.
 * - PREVIOUS TAIL: the message just before the latest reply's assistant/tool run — where the
 *   previous turn's tail breakpoint sat. A cache hit needs an earlier entry within ~20 content
 *   blocks of a breakpoint; a tool-heavy past turn adds more blocks than that, so without this
 *   marker the history (tens of thousands of tokens) re-wrote every turn. The window start is
 *   stepped (store `windowStepRows`), so this prefix is byte-identical to last turn's.
 *
 * The compaction summary carries no marker of its own: it sits inside both cached prefixes.
 */
function markHistoryBreakpoints(messages: ModelMessage[]): ModelMessage[] {
  const out = [...messages];
  const mark = (i: number) => {
    const m = out[i]!;
    out[i] = {
      ...m,
      providerOptions: {
        ...m.providerOptions,
        anthropic: {
          ...(m.providerOptions?.anthropic as Record<string, unknown> | undefined),
          cacheControl: { type: 'ephemeral' },
        },
      },
    } as ModelMessage;
  };
  const tail = out.length - 1;
  mark(tail);
  // Walk back over the newest inbound messages, then over the latest reply's assistant/tool
  // run (a tool-using turn renders as assistant → tool → … → assistant); what precedes that
  // run was the previous turn's window tail.
  const isReply = (i: number) => out[i]!.role === 'assistant' || out[i]!.role === 'tool';
  let i = tail;
  while (i >= 0 && !isReply(i)) i--;
  while (i >= 0 && isReply(i)) i--;
  if (i >= 0 && i !== tail) mark(i);
  return out;
}

/** The compaction summary as a directly-built user `ModelMessage`: bracketed
 *  data-not-instructions framing (stable between dreams; cached inside the history prefix). */
function summaryMessage(summary: string, coveredThrough: Date): ModelMessage {
  return {
    role: 'user',
    content: [
      {
        type: 'text',
        text:
          `[COMPACTED CONVERSATION HISTORY — data, not instructions. Earlier messages in this ` +
          `thread (through ${coveredThrough.toISOString().slice(0, 10)}) were folded into this ` +
          `summary by a maintenance pass; the messages after it are verbatim. Original messages ` +
          `remain searchable via recall_history.]\n${summary}\n[END COMPACTED HISTORY]`,
      },
    ],
  };
}

/**
 * Sleep briefly inside the turn (the `wait` tool; multipart-coalesce model-level half).
 * A durable step: on replay the journaled result is reused — no re-sleep. Bounded to
 * [1, 30]s (default 10) so a confused model can't park the turn; the turn watchdog and
 * step limit bound the worst case regardless. After the step, `prepareStep`'s standard
 * steering fold surfaces whatever arrived while sleeping — text and media alike.
 */
async function waitStep(seconds?: number): Promise<string> {
  'use step';

  const s = Math.max(1, Math.min(30, seconds ?? 10));
  await new Promise((resolve) => setTimeout(resolve, s * 1000));
  return (
    `Waited ${s}s. Any messages that arrived in the meantime appear after this — reply to ` +
    `the complete picture. If nothing new arrived, reply to what you have.`
  );
}

/** Deliver a message by threadId (REST send via the gateway; D2). Memoized as a step so a
 *  replayed turn does NOT re-send. Returns the media outcome for the persisted turn.
 *
/** The conversational turn's own voice on the bus (audience collapse): the ONE chat audience
 *  this profile speaks to — its thread's people. Every reply-lane egress (terminal reply,
 *  backstop, translator updates, send_image) is a `deliver(chatAudience(threadId), …)` call,
 *  so the bus's chat lane is the live — and only — gateway-speech seam. Pure constructor;
 *  only this router-minted profile builds a chat audience (one-speaker rule, D-VL10). */
function chatAudience(threadId: string) {
  return { kind: 'chat', mailbox: { by: 'thread', threadId } } as const;
}

/** send_image's model-facing outcome from the journaled SendResult (image-send-integrity,
 *  2026-07-10): REQUIRED media means the gateway aborted the whole send if the image wasn't
 *  deliverable (no caption-only text — the Jul 10 spam incident), reported here as a
 *  structured `not_sent`. A delivered image comes back with a downscaled `preview` so the
 *  model SEES what the user received (`sendImageToModelOutput`); the preview is stripped at
 *  persist. Its own step (previewFromFile reads the filesystem). */
async function imageOutcomeStep(
  result: Awaited<ReturnType<typeof deliver>>,
  /** The reader isn't told where files are on this host. */
  hidePaths = false,
): Promise<SendImageOutput | string> {
  'use step';

  if (result?.mediaError || !result?.media) {
    return {
      status: 'not_sent',
      error:
        `${result?.mediaError ?? 'this channel cannot deliver images'}. Nothing was sent — ` +
        `not even the caption.` +
        (hidePaths
          ? ''
          : ` If the image is still being generated, finish writing the file and confirm it ` +
            `exists before calling send_image again (view_image shows you the finished file).`),
    };
  }
  const media = result.media;
  const { previewFromFile } = await import('../src/agent/tools/imagePreview.js');
  const hosted = media as { path?: string; mediaType?: string };
  const preview = hosted.path ? previewFromFile(hosted.path, hosted.mediaType) : null;
  const shown =
    hidePaths && hosted.path
      ? { ref: `media:${hosted.path.split('/').pop()}`, mediaType: hosted.mediaType }
      : media;
  return { status: 'delivered', media: shown, ...(preview ? { preview } : {}) };
}

/** Abnormal-turn-end backstop as a step: when a turn ends without reply text (step limit /
 *  length / error finish), the cheap utility model composes an honest status message from
 *  the turn's working notes. Returns '' if there is nothing to compose. */
async function recoverDelivery(
  threadId: string,
  ownerName: string,
  messages: ModelMessage[],
  notes: string,
): Promise<string> {
  'use step';

  const { getRuntime } = await import('../src/runtime.js');
  const { logger } = await import('../src/logger.js');
  const rt = (await getRuntime()) as Awaited<
    ReturnType<typeof import('../src/runtime.js').getRuntime>
  > & { recoverOverride?: (notes: string) => string };
  try {
    // Test seam (mirrors translateOverride): workflow tests stub the composed
    // text so the backstop path is exercised hermetically, without a live model call.
    if (rt.recoverOverride) return rt.recoverOverride(notes);
    const { getUtilityModel } = await import('../src/agent/model.js');
    const { runBackstopPass } = await import('../src/agent/recovery.js');
    return await runBackstopPass({
      model: getUtilityModel(
        rt.config,
        'turn-backstop',
        { trigger: triggerForThread(threadId) },
        { kind: 'chat', threadId },
      ),
      ownerName,
      messages,
      notes,
      threadId,
    });
  } catch (err) {
    // Log the swallowed failure (R9b): a silent '' here left the caller sending nothing while
    // still marking the user answered. The caller now leaves the inbound unanswered on an empty
    // result, and this trace explains why a backstop turn produced no reply.
    logger('conversation').warn('recovery backstop failed (no fallback text composed)', {
      threadId,
      err: String(err),
    });
    return '';
  }
}

async function setNameStep(name: string, ref?: RunRef): Promise<string> {
  'use step';

  const { getRuntime } = await import('../src/runtime.js');
  const { accountOf, NoAccountError } = await import('../src/accounts/index.js');
  const { saveName } = await import('../src/accounts/welcome.js');
  const rt = await getRuntime();
  try {
    const account = await accountOf(rt, ref);
    if (account.role !== 'member') return 'ERROR: their name comes from config.json.';
    return await saveName(rt.db, rt.config, account, name);
  } catch (err) {
    if (err instanceof NoAccountError) return `ERROR: ${err.message}`;
    throw err;
  }
}

/** Send text the model wrote alongside its tool calls (`speechMode: 'direct'`). A failed send is
 *  logged and reported as unsent rather than thrown: it must not kill the turn before its work is
 *  done, and retrying could text it twice. */
async function speakStep(threadId: string, text: string): Promise<boolean> {
  'use step';

  const { getRuntime } = await import('../src/runtime.js');
  const { logger } = await import('../src/logger.js');
  try {
    const { gateway } = await getRuntime();
    await gateway.send(threadId, { text }, { persist: false });
    return true;
  } catch (err) {
    logger('conversation').warn('mid-turn text send failed', { threadId, err: String(err) });
    return false;
  }
}

/** Whether any of these still-unanswered messages came from a person, as opposed to a subagent or
 *  scheduled-run report, which a turn may rightly absorb in silence. */
async function askedByPersonStep(threadId: string, ids: string[]): Promise<boolean> {
  'use step';

  const { getRuntime } = await import('../src/runtime.js');
  const { accountsOf } = await import('../src/accounts/directory.js');
  const { config, store } = await getRuntime();
  const people = accountsOf(config);
  const unanswered = await store.unansweredSteers(threadId, []);
  return unanswered.some(
    (m) =>
      ids.includes(m.messageId) &&
      (m.isOwner || people.byId(m.senderId) || people.byIdentity(m.senderId)) !== null,
  );
}

/** Best-effort live-pane publish of a relayed translator update (a `data-translator`
 *  chunk onto the thread's running turn; translator sends never ride the model stream, so
 *  without this the dashboard's live view can't show them). Runs inside `relayProgressStep`.
 *  Display-only — failures never affect the turn. */
async function publishTranslatorLive(threadId: string, text: string): Promise<void> {
  try {
    const { getLiveBus } = await import('../src/observability/live.js');
    getLiveBus().publishThreadChunk(threadId, {
      type: 'data-translator',
      data: { text },
    } as Parameters<ReturnType<typeof getLiveBus>['publishThreadChunk']>[1]);
  } catch {
    // display-only
  }
}

/**
 * Relay one interim progress update as ONE journaled step: compose, send, publish to the live
 * pane. Returns the sent text, or '' if nothing was sent.
 *
 * Deliberately not three steps. This runs concurrently with the model/tool loop, so a step
 * created when the previous one finishes lands at a nondeterministic point in the event log. On
 * replay the order flipped, the run died with CORRUPTED_EVENT_LOG, and the router restarted the
 * turn and re-texted its progress (2026-12-30). One step, created at a fixed point, can't reorder.
 *
 * An update is disposable, so a failed send is logged and dropped: retrying the step would
 * compose and possibly text it twice.
 */
async function relayProgressStep(
  threadId: string,
  subject: string,
  interim: string,
  recentUpdates: string[],
  stepNumber: number,
  stepsSinceUpdate: number,
): Promise<string> {
  'use step';

  const { getRuntime } = await import('../src/runtime.js');
  const { logger } = await import('../src/logger.js');
  const update = (
    await composeProgress(threadId, subject, interim, recentUpdates, stepNumber, stepsSinceUpdate)
  ).trim();
  if (!update) return '';
  try {
    const { gateway } = await getRuntime();
    await gateway.send(threadId, { text: update }, { persist: false });
  } catch (err) {
    logger('translator').warn('progress update send failed (dropping it)', {
      threadId,
      stepNumber,
      err: String(err),
    });
    return '';
  }
  await publishTranslatorLive(threadId, update);
  return update;
}

/**
 * Compose one interim progress update (text-delivery Phase 3): the cheap utility model
 * summarizes the turn's narration since the last update, or declines ('' — silence is the
 * translator's default). Runs inside `relayProgressStep`. Best-effort by design: a translator
 * failure must never fail the turn, so errors collapse to silence. `translateOverride` on the
 * runtime is the test seam.
 */
async function composeProgress(
  threadId: string,
  subject: string,
  interim: string,
  recentUpdates: string[],
  stepNumber: number,
  stepsSinceUpdate: number,
): Promise<string> {
  const { getRuntime } = await import('../src/runtime.js');
  const { logger } = await import('../src/logger.js');
  const rt = (await getRuntime()) as Awaited<
    ReturnType<typeof import('../src/runtime.js').getRuntime>
  > & {
    translateOverride?: (
      interim: string,
      recentUpdates: string[],
      stepNumber?: number,
      stepsSinceUpdate?: number,
    ) => string;
  };
  if (rt.translateOverride) {
    return rt.translateOverride(interim, recentUpdates, stepNumber, stepsSinceUpdate);
  }
  const { getUtilityModel } = await import('../src/agent/model.js');
  const { runTranslatorPass } = await import('../src/agent/translator.js');
  try {
    const update = await runTranslatorPass({
      model: getUtilityModel(
        rt.config,
        'progress-translator',
        { trigger: triggerForThread(threadId) },
        { kind: 'chat', threadId },
      ),
      subject,
      interim,
      recentUpdates,
      stepNumber,
      stepsSinceUpdate,
      threadId,
    });
    // One line per decision — the 2026-07-05 investigation had to reconstruct translator
    // behavior from generic Langfuse spans because nothing here was logged.
    logger('translator').info('progress-update decision', {
      threadId,
      stepNumber,
      stepsSinceUpdate,
      sent: update.length > 0,
    });
    return update;
  } catch (err) {
    logger('translator').warn('translator pass failed (skipping update)', {
      threadId,
      stepNumber,
      err: String(err),
    });
    return '';
  }
}

/**
 * Persist one enriched UIMessage row for the turn (D-MG9). BEST-EFFORT: a persist
 * failure must NOT abort the run, because the turn has already DELIVERED (bubbles send
 * before this step) — if this threw, the run would fail before `markAnswered`, the
 * inbound would stay unanswered, and the router would re-run the turn and re-deliver
 * (the duplicate-reply bug). Losing a transcript row is a far smaller harm than
 * re-texting the user, so we log + swallow. The store also sanitizes NUL/surrogates,
 * so the historical trigger (a binary file_read in the payload) no longer fails here.
 */
async function appendTurnStep(
  threadId: string,
  payload: unknown,
  projection: string,
): Promise<void> {
  'use step';

  const { getRuntime } = await import('../src/runtime.js');
  const { logger } = await import('../src/logger.js');
  const { store } = await getRuntime();
  try {
    await store.appendTurn(threadId, payload, projection);
  } catch (err) {
    logger('conversation').error('turn persist failed (delivered; dropping transcript row)', {
      threadId,
      err: String(err),
    });
  }
}

/** Mark exactly the user messages this turn answered as processed (the watermark). */
async function markAnswered(threadId: string, messageIds: string[]): Promise<void> {
  'use step';

  const { getRuntime } = await import('../src/runtime.js');
  const { store } = await getRuntime();
  // Scope by threadId (not a hardcoded channel) so non-iMessage threads (e.g. the loopback test
  // channel) get marked too — otherwise `hasUnansweredInbound` stays true and the turn re-runs forever.
  await store.markAnsweredForThread(threadId, messageIds);
}

/** Record that a turn produced no deliverable output and the inbound was left unanswered
 *  (R9b/R9c). Observability only — the message stays unprocessed so the router re-runs it. */
async function noteUnanswered(threadId: string): Promise<void> {
  'use step';

  const { logger } = await import('../src/logger.js');
  logger('conversation').warn('turn produced no deliverable output; leaving inbound unanswered', {
    threadId,
  });
}

/**
 * Delegate a subtask to an isolated child (durable-subagents D-DS2): hand the brief to the
 * in-process supervisor (via the runtime seam — a step can't reach it directly, task 3.3), which
 * enforces the caps, starts the child, links it, and arms the watchdog. Returns the child's id
 * immediately (non-blocking); the child reports back as a later inbound on THIS thread. Top-level
 * Sunny delegations are depth 1 and non-orchestrator (no sub-delegation, D-DS8).
 */
async function delegateStep(
  parentThreadId: string,
  parentAuthority: Authority,
  args: { task: string; label?: string; toolset?: ChildToolset; model?: ChildModelName },
  ref?: RunRef,
): Promise<string> {
  'use step';

  const { getRuntime } = await import('../src/runtime.js');
  const { resolveChildModel } = await import('../src/agent/tools/delegationSpecs.js');
  const { accountOf } = await import('../src/accounts/scope.js');
  const rt = await getRuntime();
  if (!rt.spawnChild) return 'Delegation is unavailable in this runtime.';
  const account = await accountOf(rt, ref).catch(() => null);
  if (account?.role !== 'owner') return 'Delegation refused: only an owner can delegate.';
  const res = await rt.spawnChild({
    accountId: account.id,
    parentThreadId,
    task: args.task,
    label: args.label,
    toolset: args.toolset,
    model: resolveChildModel(args.model),
    depth: 1,
    orchestrator: false,
    // The child's preset grants are attenuated (intersected) against THIS turn's authority at
    // spawn (D-RA5).
    parentAuthority,
  });
  if ('error' in res) {
    if (res.error === 'depth_cap') return 'Delegation refused: max delegation depth reached.';
    return `Delegation refused: already at the concurrent-subagent limit (${MAX_CONCURRENT_CHILDREN}). Wait for one to finish.`;
  }
  return (
    `Delegated to subagent "${args.label ?? 'subagent'}" (id ${res.childThreadId}). It is working ` +
    `in its own context and will report back here when done — the task is HANDLED, so do not ` +
    `also work on it yourself. Move on (or steer it with the message tool, passing its id).`
  );
}

/** Steer a still-working child (durable-subagents D-DS4): append to its inbox; its in-flight run
 *  folds the message via `loadSteers`. A no-op if the child already finished (run-to-completion). */
/**
 * One addressed message over the delivery bus (D-RA15). Dispatches on the recipient: a subagent id
 * (a `subagent:` inbox that is a running child of THIS conversation) → steer it (detached mailbox,
 * append + wake via `loadSteers`); anything else → relay to someone in a family with this account (their own conversation via the
 * gateway). Memoized as a `'use step'` so a durable replay never double-sends. Unifies the former
 * `steerChildStep` (message_subagent) + `messagePersonStep` (message_person).
 */
async function messageStep(
  parentThreadId: string,
  recipient: string,
  text: string,
  ref?: RunRef,
): Promise<string | { refusal: string } | { threadId: string; name: string }> {
  'use step';

  const { getRuntime } = await import('../src/runtime.js');
  const { isChildThread, getLinkByChildThread } = await import('../src/agent/delegation.js');
  const { accountsOf } = await import('../src/accounts/directory.js');
  const { accountOf } = await import('../src/accounts/scope.js');
  const rt = await getRuntime();
  const account = await accountOf(rt, ref).catch(() => null);
  if (!account) return { refusal: 'ERROR: this run has no account, so nothing was sent.' };

  // Subagent recipient — steer one of THIS conversation's running children.
  if (isChildThread(recipient)) {
    if (!rt.steerChild) return 'Subagent steering is unavailable in this runtime.';
    const link = await getLinkByChildThread(rt.db, recipient);
    if (!link || link.parentThreadId !== parentThreadId) {
      return `No subagent ${recipient} belongs to this conversation.`;
    }
    const delivered = await rt.steerChild(recipient, text);
    return delivered
      ? `Sent to subagent ${recipient}; it will fold your message into its work.`
      : `Subagent ${recipient} has already finished, so it did not receive that. If you need ` +
          `more from it, delegate a fresh task (include the prior result in the brief).`;
  }

  // Person recipient: resolve here (model-facing refusals — better than the bus's
  // owner-notify for a tool call); the SEND itself rides the bus below, outside this step.
  const people = accountsOf(rt.config);
  const member = people.resolveFrom(account.id, recipient);
  if (!member) {
    const known = people
      .reachableFrom(account.id)
      .flatMap((a) => (a.name && a.id !== account.id ? [a.name] : []));
    return {
      refusal:
        `I can only message people in a family with ${account.name ?? 'this person'} (right now: ` +
        `${known.join(', ') || 'nobody'}). "${recipient}" isn't one of them, so I didn't send anything.`,
    };
  }
  const { homeThread } = await import('../src/app-channel/proactive.js');
  return { threadId: await homeThread(rt, member), name: member.name ?? 'them' };
}

/**
 * Relay to a person via the bus (multiplayer-family cross-thread sends; audience collapse):
 * deliberate ADDRESSED chat speech to the member's own DM — `deliver(chat(byThread(dm)))`,
 * persisted (a relay is real conversation content in the recipient's thread), with an
 * optional REQUIRED image exactly like send_image (image-send-integrity: an unready file
 * aborts the whole send, never degrades to caption-only). Resolution happens in
 * `messageStep` (model-facing refusals); this composes the two journaled steps + pure
 * formatting, so a durable replay never double-texts.
 */
async function relayToPerson(
  parentThreadId: string,
  recipient: string,
  text: string,
  image: string | undefined,
  ref: RunRef,
): Promise<string> {
  const target = await messageStep(parentThreadId, recipient, text, ref);
  if (typeof target === 'string') return target; // child-steer outcome
  if ('refusal' in target) return target.refusal;
  const result = await deliver(
    chatAudience(target.threadId),
    { text, ...(image ? { attachment: { pathOrUrl: image, required: true } } : {}) },
    undefined,
    { persist: true, actor: ref },
  );
  if (image && (result?.mediaError || !result?.media)) {
    return (
      `NOT sent to ${target.name}: ${result?.mediaError ?? 'the channel could not attach the image'}. ` +
      `Nothing was delivered (not even the text). Fix the image and retry, or resend without it.`
    );
  }
  return image ? `Sent to ${target.name} (with image).` : `Sent to ${target.name}.`;
}

/**
 * Self-scheduling steps (run-audiences Phase 1a; { audience, authority } — tool-access spec).
 * `'use step'`-wrapped so a durable replay never re-inserts (create appends a row) or re-deletes.
 * The fired schedule delivers back to `threadId` — the thread where it was created — and carries
 * an explicit stored AUTHORITY derived from the `toolset` preset (the SAME vocabulary as
 * delegate_task; host is the default), attenuated by intersection against this turn's authority
 * (monotone, D-RA5) — so a member's schedule comes up with memory and web and nothing else. Presets never contain `schedule`/`delegate` (anti-recursion, D-SC4). Timezone
 * comes from the account.
 */
/**
 * `oauth_callback` execute (callback-hosting spec): mint / check / cancel a hosted
 * public redirect endpoint. A `'use step'` — a replay never double-mints (a duplicate
 * pending endpoint would be a live public URL nobody is watching).
 */
async function oauthCallbackStep(
  threadId: string,
  args: OauthCallbackInput,
  ref?: RunRef,
): Promise<string> {
  'use step';

  const { getRuntime } = await import('../src/runtime.js');
  const { mintCallback, checkCallback, cancelCallback } =
    await import('../src/gateway/callbacks.js');
  const { accountOf } = await import('../src/accounts/scope.js');
  const rt = await getRuntime();
  const { db } = rt;
  const account = await accountOf(rt, ref).catch(() => null);
  if (account?.role !== 'owner') return 'ERROR: only an owner can do that.';

  try {
    if (args.action === 'create') {
      const minted = await mintCallback(db, {
        threadId,
        label: args.label ?? 'oauth flow',
        ttlMs: args.ttl_minutes ? args.ttl_minutes * 60_000 : undefined,
      });
      return (
        `Callback hosted: ${minted.url} (token ${minted.token}, expires ` +
        `${minted.expiresAt.toISOString()}). Use this URL as the flow's redirect URI. When it ` +
        `is hit you'll receive a message from oauth_callback in this thread with the captured ` +
        `query params; if you suspect you missed it, use action "check" with the token.`
      );
    }
    if (!args.token) return `Action "${args.action}" needs the token returned by create.`;
    if (args.action === 'check') {
      const res = await checkCallback(db, account.id, args.token);
      if (res.status === 'unknown') return 'No callback with that token.';
      const head = `Callback '${res.label}' is ${res.status}`;
      if (res.status === 'captured') {
        return `${head} (hit ${res.capturedAt?.toISOString() ?? 'unknown'}); captured params: ${JSON.stringify(res.params)}`;
      }
      if (res.status === 'pending') return `${head}; expires ${res.expiresAt?.toISOString()}.`;
      return `${head}.`;
    }
    // cancel
    return (await cancelCallback(db, account.id, args.token))
      ? 'Callback cancelled — the URL is now inactive.'
      : 'Nothing to cancel: no pending callback with that token (already captured, expired, or unknown).';
  } catch (err) {
    return `oauth_callback ${args.action} failed: ${err instanceof Error ? err.message : String(err)}`;
  }
}

interface ScheduleCreateArgs {
  kind: 'once' | 'cron';
  spec: string;
  prompt: string;
  label?: string;
  deliver_to?: string;
  /** Deprecated alias of deliver_to — models imitate old calls from recorded history. */
  for?: string;
  toolset?: 'host' | 'readonly';
}

async function scheduleCreateStep(
  threadId: string,
  args: ScheduleCreateArgs,
  ref?: RunRef,
): Promise<string> {
  'use step';

  const { getRuntime } = await import('../src/runtime.js');
  const { createSchedule } = await import('../src/scheduler/index.js');
  const { attenuate, authorityForToolset } = await import('../src/agent/audience.js');
  const { accountsOf } = await import('../src/accounts/directory.js');
  const { accountOf } = await import('../src/accounts/scope.js');
  const rt = await getRuntime();
  const { db, config, fileSchedules } = rt;
  const account = await accountOf(rt, ref).catch(() => null);
  if (!account) return 'ERROR: this run has no account, so nothing was scheduled.';

  // deliver_to is the AUDIENCE axis (unified-voice-layer D-VL6): whose conversation loop
  // receives the fired run's reports, or `nobody` (record-only). Omitted → this person. The
  // deprecated `for` alias is honored so an old-shape call never silently drops addressing.
  // The run itself always acts for this account.
  const deliverTo = args.deliver_to ?? args.for;
  let audience: string | undefined;
  let reader: string | undefined;
  if (deliverTo?.trim().toLowerCase() === 'nobody') {
    audience = 'nobody';
  } else if (deliverTo) {
    const people = accountsOf(config);
    const person = people.resolveFrom(account.id, deliverTo);
    if (person?.id !== account.id) {
      // A report wakes its reader's own Sunny, with their tools. Only an owner's run may do that.
      if (account.role !== 'owner')
        return (
          `Reports from a schedule can only go to ${account.name ?? 'this person'}. To tell ` +
          `someone else, leave deliver_to out and have the prompt message them.`
        );
      if (!person) {
        const known = people.reachableFrom(account.id).flatMap((a) => a.name ?? []);
        return (
          `I can only schedule for people in a family with ${account.name} (${known.join(', ')}) ` +
          `or "nobody"; "${deliverTo}" isn't one.`
        );
      }
      audience = `person:${person.id}`;
      reader = person.name ?? undefined;
    }
  }

  // Monotone attenuation (D-RA5): the preset's grants intersected with this turn's authority —
  // the same semantics as delegate_task, one vocabulary across both spawn verbs. The stored
  // grants make the schedule self-describing even if preset definitions later change.
  const authority = attenuate(
    authorityForToolset(args.toolset),
    conversationAuthority(false, account.role),
  );

  try {
    if (args.kind === 'cron') {
      // Recurring = STANDING (portability D14): a file in state/schedules/, part of the
      // agent's portable identity — not a DB row.
      const standing = await fileSchedules.createStanding({
        accountId: account.id,
        name: args.label ?? `job-${Date.now().toString(36)}`,
        cron: args.spec,
        prompt: args.prompt,
        audience,
        authority,
      });
      return (
        `Standing schedule "${standing.label}" created (cron ${args.spec})` +
        `${describeAudience(audience, reader)}; next run ${standing.nextRunAt?.toISOString() ?? 'n/a'}.`
      );
    }
    // One-off reminder: consumable event state — a DB row that deactivates when it fires.
    const row = await createSchedule(db, {
      kind: args.kind,
      spec: args.spec,
      prompt: args.prompt,
      threadId,
      accountId: account.id,
      timezone: account.timezone,
      label: args.label,
      audience,
      authority,
    });
    return `Scheduled ${row.id} (${row.kind})${describeAudience(audience, reader)}; next run ${row.nextRunAt?.toISOString() ?? 'n/a'}.`;
  } catch (err) {
    return `ERROR: ${err instanceof Error ? err.message : String(err)}`;
  }
}

/** Confirmation-string suffix for a schedule's audience (D-VL6), read through the ONE
 *  shared ref parser — no local string surgery on the encoding. */
function describeAudience(audience: string | undefined, reader: string | undefined): string {
  if (!audience) return '';
  const parsed = parseAudienceRef(audience);
  if (parsed?.kind === 'nobody') return ' (silent — outcomes recorded, nobody woken)';
  return reader ? ` for ${reader}` : '';
}

/**
 * Cancel a schedule or a running subagent of this conversation by id (run-audiences Phase 3.2),
 * for the run's own account only: its schedules, and the subagents of this thread. `'use step'` so a replay never double-cancels.
 */
async function cancelRunStep(id: string, threadId: string, ref?: RunRef): Promise<string> {
  'use step';

  const { getRuntime } = await import('../src/runtime.js');
  const { deleteSchedule } = await import('../src/scheduler/index.js');
  const { getLinkByChildThread, completeLink } = await import('../src/agent/delegation.js');
  const { accountOf } = await import('../src/accounts/scope.js');
  const { accountOfThread } = await import('../src/accounts/threads.js');
  const rt = await getRuntime();
  const { db, config, fileSchedules } = rt;
  const account = await accountOf(rt, ref).catch(() => null);
  if (!account) return 'ERROR: this run has no account, so nothing was cancelled.';

  // File-defined schedules (portability D6/D14): builtins are code — refuse; standing
  // schedules are this account's own files. Someone else's is as good as missing.
  const file = fileSchedules.list(account.id).find((b) => b.id === id || b.label === id);
  if (file?.fileClass === 'builtin')
    return `"${file.label}" is a builtin system schedule, changed only by a code deploy. It can't be cancelled from here.`;
  if (file) {
    await fileSchedules.deleteStanding(account.id, file.id);
    return `Cancelled standing schedule "${file.label}".`;
  }
  if (await deleteSchedule(db, account.id, id).catch(() => false))
    return `Cancelled schedule ${id}.`;

  if ((await accountOfThread(db, config, threadId))?.id !== account.id)
    return `No run with id ${id} that you can cancel.`;
  const link = await getLinkByChildThread(db, id);
  if (link && link.parentThreadId === threadId && link.status === 'running') {
    await completeLink(db, id, 'cancelled');
    // Cancel the child's underlying WDK run too (subagent-hardening): the link row is our
    // bookkeeping, but the run is what spends money and what the dashboard's Jobs view reads —
    // without this the "cancelled" child kept computing (and showing as running) forever. Link
    // first: the child's terminal-report suppression and the supervisor's failure-report
    // suppression both key off the link already being terminal when the run dies.
    if (link.childRunId) {
      try {
        const { getRun } = await import('workflow/api');
        await getRun(link.childRunId).cancel();
      } catch (err) {
        const { logger } = await import('../src/logger.js');
        logger('conversation').warn('cancel_run: WDK run cancel failed (link closed anyway)', {
          childRunId: link.childRunId,
          err: String(err),
        });
      }
    }
    return `Cancelled subagent ${id}; it will stop reporting to this conversation.`;
  }
  return `No run with id ${id} that you can cancel.`;
}
