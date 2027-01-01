import { tool } from '@ai-sdk/provider-utils';
import { buildTurnModel, type MockResponseDescriptor } from '../src/agent/turnModel.js';
import { MESSAGE_SPEC } from '../src/agent/tools/messageSpec.js';
import { type Audience, type RunIdentity, subjectName } from '../src/agent/audience.js';
import { finalizeSpeech } from '../src/agent/voice.js';
import type { McpToolDef } from '../src/mcp/turnTools.js';
import { deliver, grantTools, incompleteReport, streamReporter } from './runShell.js';

/**
 * Durable job for a fired schedule — the scheduled-job PROFILE of the shared run shell
 * (scheduling D-SC2/5; durable-subagents D-DS11/D-DS14). Runs an autonomous `WorkflowAgent`
 * (D-DE1/2): each LLM call and tool call is a durable workflow step, so a crash mid-run resumes
 * from the last completed step instead of re-running the whole agent.
 *
 * The run's toolset is its stored AUTHORITY ({ audience, authority } — tool-access spec): the
 * grants the creating turn endowed at `schedule_create` (derived from the `toolset` preset —
 * the same host/readonly vocabulary as delegate_task — attenuated against the creator), mapped
 * through the shared `grantTools` builder. Legacy rows (null authority, pre-preset) get the
 * memory tools. How the run SPEAKS is the AUDIENCE axis, not a grant: every scheduled run can
 * `message` the roster (a nobody-audience run's only voice — its terminal result is recorded,
 * not sent). No `schedule`/`delegate` grants ever (anti-recursion, D-SC4 — a scheduled run
 * cannot create schedules or spawn children). Tool `execute`s are step-wrapped so a replay
 * never re-applies a non-idempotent action. The outcome is always recorded (`recordRun`);
 * the run is a REPORTER (unified-voice-layer D-VL1): its final text is an attributed report
 * to its audience's conversation loop, mediated by a woken relay turn — never a direct
 * gateway send — and a `nobody`-audience maintenance schedule (nightly memory consolidation)
 * records its result while waking nothing.
 */
export interface ScheduledJobInput {
  scheduleId: string;
  runId: string;
  prompt: string;
  ownerName: string;
  /** Who the fired run is for — its reports land on this audience's conversation loop
   *  (unified-voice-layer D-VL1). `nobody` = record-only (structurally silent, e.g.
   *  nightly consolidation). */
  audience: Audience;
  /** The schedule's label, used to attribute the run's reports (`<label> (scheduled): …`,
   *  D-VL2); omitted → a generic "schedule". */
  label?: string;
  /** The grants this run is endowed (D-RA5); omitted → the memory-maintenance default. */
  authority?: string[];
  /** Model id for this run (D-DS9); defaults to the standard job model. */
  model?: string;
}

/** Default model for a scheduled run; overridable per run (D-DS9). */
const DEFAULT_SCHEDULED_MODEL = 'deepseek/deepseek-v4.1-flash-1214';

/** Legacy grants (rows created before stored authority existed): the memory tools —
 *  the old scheduled-run profile. New rows always store explicit grants. */
const DEFAULT_SCHEDULE_GRANTS = ['memory_read', 'memory_write'];

export async function runScheduledJob(input: ScheduledJobInput): Promise<void> {
  'use workflow';

  // The one-speaker constructibility gate (D-VL10): a worker input can never carry a chat
  // audience — only the router mints chat runs. Defense against hand-crafted inputs; the
  // spawn surfaces themselves only produce nobody/agent.
  if (input.audience.kind === 'chat') {
    throw new Error('a scheduled run cannot have a chat audience (one-speaker rule, D-VL10)');
  }

  const grants = input.authority ?? DEFAULT_SCHEDULE_GRANTS;
  const setup = await buildSetup(
    input.model ?? DEFAULT_SCHEDULED_MODEL,
    input.audience,
    grants,
    input.label,
  );

  // The run's identity stamps every report it emits (D-VL2/D-VL10).
  const identity: RunIdentity = {
    id: input.scheduleId,
    name: input.label ?? 'schedule',
    kind: 'scheduled',
  };
  // The audience's bound thread, when it has one (Langfuse session + run-scoped tools).
  const boundThreadId =
    input.audience.kind !== 'nobody' && input.audience.mailbox.by === 'thread'
      ? input.audience.mailbox.threadId
      : undefined;

  const { text, cutOff, notes } = await streamReporter({
    // `observe` gives the fired run exactly-once generation spans in Langfuse. Session = the
    // audience's thread when it has one; otherwise group the schedule's firings together.
    model: buildTurnModel(
      setup.modelId,
      setup.testModelResponses,
      {
        functionId: 'scheduled-job',
        sessionId: boundThreadId ?? `schedule:${input.scheduleId}`,
      },
      { trigger: 'schedule' },
      {
        kind: 'scheduled',
        taskId: input.scheduleId,
        ...(input.label ? { label: input.label } : {}),
        ...(boundThreadId ? { threadId: boundThreadId } : {}),
        ...(input.audience.kind !== 'nobody' && input.audience.mailbox.by === 'person'
          ? { person: input.audience.mailbox.person }
          : {}),
      },
    ),
    instructions: setup.instructions,
    tools: {
      // Grant-mapped tools (the shared builder): memory, host, registries, live MCP tools.
      // ownerScope: a scheduled run may edit the owner-core files only when it acts FOR the
      // owner (a household/owner-audience run, e.g. consolidation) — never for a family subject.
      ...grantTools(grants, {
        ownerScope: setup.subject === input.ownerName,
        runs: {
          threadId: boundThreadId ?? '',
          subject: setup.subject,
        },
        mcpTools: setup.mcpTools,
        tasks: {
          who: input.audience.kind === 'nobody' ? null : setup.subject,
          unattended: true,
        },
      }),
      // How the run SPEAKS is the AUDIENCE axis, never a grant (D-RA14 revised 2026-07-07):
      // - message: EVERY scheduled run can deliberately fan out to roster members — including a
      //   nobody-audience run (whose terminal result is recorded only; the message tool is its
      //   one way to reach people, e.g. a job briefing each member). Roster-only; a delivering
      //   run is refused its OWN subject (that person gets the terminal report — no double-send).
      // No send_image (unified-voice-layer D-VL9): a reporter references produced media by path
      // in its report; the mediating conversation turn sends it with its own send_image.
      message: tool({
        ...MESSAGE_SPEC,
        execute: ({ recipient, text }) => scheduledMessage(input.audience, recipient, text),
      }),
    },
    providerOptions: {
      anthropic: { thinking: { type: 'adaptive', display: 'omitted' }, effort: 'high' },
    },
    messages: [{ role: 'user', content: input.prompt }],
    // Mid-task <report> blocks deliver as they complete (the reporter voice block PROMISES
    // immediate delivery — code-review 2026-07-15: the prompt contract without this wiring
    // silently dropped blocker reports written before a later tool step).
    reportBlocks: { send: (text) => deliver(input.audience, text, identity) },
  });

  // Record-always ⟂ report-by-audience (D-DS14; unified-voice-layer D-VL1): the RAW outcome is
  // recorded first (so every run is inspectable), then the parsed speech is dispatched as ONE
  // attributed report to the audience's conversation loop — never a direct gateway send. A
  // `nobody` audience records only (deliver no-ops); a final containing the silence sentinel
  // delivers nothing. Leftover <report> blocks in the FINAL text (never seen by the
  // step-boundary scan) are folded into the terminal report rather than delivered separately —
  // each agent delivery wakes the relay loop, so N separate sends could drive N relay turns
  // (code-review 2026-07-15).
  // A run that never finished is recorded and reported as incomplete, not passed off as done.
  await recordRun(input.runId, cutOff ? incompleteReport(cutOff, text || notes) : text);
  const speech = finalizeSpeech(text, 'reporter');
  const spoken = [...speech.reports, speech.final].filter(Boolean).join('\n\n');
  const terminal = cutOff && !speech.sentinel ? incompleteReport(cutOff, spoken || notes) : spoken;
  await deliver(input.audience, terminal, identity);
}

interface ScheduledSetup {
  instructions: string;
  modelId: string;
  /** The audience's canonical subject name (resolved in the step, where config is visible). */
  subject: string;
  /** Live MCP server tool defs (mcp D-MCP6/7) — discovered here only when the run holds the
   *  `mcp` grant; plain data, so it journals across the step boundary. */
  mcpTools?: McpToolDef[];
  testModelResponses?: MockResponseDescriptor[];
}

/**
 * Build the autonomous-run instructions + model config once, in a step, so they stay stable
 * across replays even though the run itself mutates the memory core mid-flight. Uses the shared
 * job-prompt builder — same identity, memory semantics, core, and SKILLS index as the interactive
 * thread — with the prompt's tool sections gated on the run's actual grants. When the run holds
 * the `mcp` grant, the enabled MCP servers' tools are discovered here (the same journaled-defs
 * seam as the owner-DM turn); connect failures degrade to a log line and never fail the run.
 * Reads the test-model seam here (in the step, where a test's `globalThis` override is visible)
 * and threads it to the body, so a scheduled run is mockable in the workflow suite.
 */
async function buildSetup(
  modelId: string,
  audience: Audience,
  grants: string[],
  label?: string,
): Promise<ScheduledSetup> {
  'use step';

  const { getRuntime } = await import('../src/runtime.js');
  const { loadCore, memoryPaths } = await import('../src/memory/index.js');
  const { loadAllSkills, renderSkillIndex } = await import('../src/skills/index.js');
  const { buildJobPrompt } = await import('../src/agent/prompt.js');
  const { testModelResponses } = await import('../src/agent/turnModel.js');
  const { config } = await getRuntime();
  const core = loadCore(memoryPaths(config.runtimeDir));
  const skillsIndex = renderSkillIndex(loadAllSkills(config), config.skills);
  // Frame the run for its subject (D-RA4), derived from the audience — a schedule fired in Kate's
  // thread reports for Kate, not the owner. `nobody` (consolidation) → owner framing.
  const subject = subjectName(audience, config);

  // Live MCP tool discovery (mcp D-MCP6/7) — only for runs endowed the `mcp` grant. No owner
  // notice channel here (the run is unattended); failures log and degrade to no tools.
  let mcpTools: McpToolDef[] | undefined;
  if (grants.includes('mcp')) {
    const { discoverMcpToolDefs } = await import('../src/mcp/turnTools.js');
    const { resolverFromEnv } = await import('../src/credentials/index.js');
    const { logger } = await import('../src/logger.js');
    mcpTools = await discoverMcpToolDefs(config, resolverFromEnv() ?? undefined, (text) => {
      logger('scheduled-job').warn('mcp notice (unattended run)', { text });
    });
  }

  return {
    instructions: buildJobPrompt(config, core, skillsIndex, {
      label,
      memoryTools: grants.includes('memory_read') || grants.includes('memory_write'),
      hostTools: grants.includes('bash'),
      subject,
    }),
    modelId,
    subject,
    mcpTools,
    testModelResponses: testModelResponses(),
  };
}

/**
 * Resolve a roster recipient for a scheduled run's deliberate fan-out (run-audiences D-RA10,
 * Phase 3.1). Roster-only; a DELIVERING run is refused its OWN audience subject — that person
 * is reached by the terminal report, so self-messaging would double-send. A nobody-audience
 * run has no terminal delivery, so it may message anyone (fan-out is its only voice). The
 * SEND itself rides the bus (`scheduledMessage` composes this step + `deliver`) — this step
 * only resolves + refuses with model-facing strings.
 */
async function scheduledResolveRecipientStep(
  audience: Audience,
  recipient: string,
): Promise<string | { threadId: string; name: string }> {
  'use step';

  const { getRuntime } = await import('../src/runtime.js');
  const { resolveRosterMember, resolveMemberThread } = await import('../src/agent/audience.js');
  const { proactiveThread } = await import('../src/app-channel/proactive.js');
  const runtime = await getRuntime();
  const { config, store } = runtime;

  const member = resolveRosterMember(recipient, config);
  if (!member) {
    const known = [config.owner.name, ...config.family.map((f) => f.name)].join(', ');
    return `I can only message the family roster (${known}); "${recipient}" isn't one, so I sent nothing.`;
  }
  if (audience.kind !== 'nobody' && member.name === subjectName(audience, config)) {
    return `${member.name}'s conversation already receives this run's report — put it in your final report instead of messaging them.`;
  }
  const threadId = await resolveMemberThread(store, member.identity);
  if (!threadId) return `I don't have a conversation with ${member.name} yet and can't start one.`;
  return { threadId: await proactiveThread(runtime, threadId), name: member.name };
}

/** Deliberate addressed fan-out through the bus: chat speech to the resolved member's DM,
 *  persisted (it is real conversation content in their thread). The message tool is the one
 *  sanctioned chat construction outside the conversation profile — deliberate + roster-guarded
 *  (the one-speaker gate governs TERMINAL audiences, which stay nobody/agent for workers). */
async function scheduledMessage(
  audience: Audience,
  recipient: string,
  text: string,
): Promise<string> {
  const target = await scheduledResolveRecipientStep(audience, recipient);
  if (typeof target === 'string') return target;
  await deliver(
    { kind: 'chat', mailbox: { by: 'thread', threadId: target.threadId } },
    text,
    undefined,
    { persist: true },
  );
  return `Sent to ${target.name}.`;
}

async function recordRun(runId: string, output: string): Promise<void> {
  'use step';

  const { eq } = await import('drizzle-orm');
  const { getRuntime } = await import('../src/runtime.js');
  const { scheduleRuns } = await import('../src/db/schema.js');
  const { db } = await getRuntime();
  await db
    .update(scheduleRuns)
    .set({ status: 'completed', output })
    .where(eq(scheduleRuns.id, runId));
}
