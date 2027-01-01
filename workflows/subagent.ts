import { buildTurnModel, type MockResponseDescriptor } from '../src/agent/turnModel.js';
import { triggerForThread } from '../src/gateway/threadId.js';
import type { AccountRole } from '../src/accounts/directory.js';
import type { RunRef } from '../src/accounts/scope.js';
import { authorityForToolset, type RunIdentity } from '../src/agent/audience.js';
import {
  SUBAGENT_BUDGET_USD,
  SUBAGENT_STEP_LIMIT,
  SUBAGENT_TOKEN_RATES_USD_PER_MTOK,
} from '../src/agent/limits.js';
import type { McpToolDef } from '../src/mcp/turnTools.js';
import { finalizeSpeech } from '../src/agent/voice.js';
import {
  deliver,
  grantTools,
  incompleteReport,
  markAnsweredStep,
  streamReporter,
} from './runShell.js';

/**
 * Delegated child run — the subagent PROFILE of the shared run shell (durable-subagents
 * D-DS2/D-DS4/D-DS5/D-DS7). Started by the delegation supervisor; runs in its OWN isolated
 * context with its OWN inbox thread (`childThreadId`, D-DS12), a least-privilege toolset (its
 * grants are the toolset preset's, attenuated against the parent's authority at spawn — D-RA5),
 * and an `agent` audience of its parent's thread. Its speech is TEXT (subagent
 * text-unification): the FINAL
 * assistant text IS the report, delivered terminally to the parent's inbox via the shared bus;
 * mid-task progress is explicit `<report>…</report>` blocks delivered at step boundaries while
 * the child keeps working; a `<no-report/>` sentinel final delivers nothing. Run-to-completion
 * (D-DS7): it does the task, reports, and ends; while in flight it folds parent→child steers via
 * `loadSteers` (D-DS4). The supervisor watches its `returnValue` for terminal failure (D-DS6).
 */

/** Least-privilege toolset presets (D-DS5): `host` (the default — full grant bundle, attenuated
 *  by the parent) or `readonly` (reads only — reserve for work that must be handled with extra
 *  care, e.g. triaging untrusted content). */
export type ChildToolset = 'host' | 'readonly';

export interface SubagentInput {
  /** The child's own inbox thread (where parent→child steers arrive). */
  childThreadId: string;
  /** The parent's inbox thread (where this child's reports/failures are delivered). */
  parentThreadId: string;
  /** The four-part brief (objective, format, sources, boundaries — design Skill §2). */
  task: string;
  /** Least-privilege toolset (D-DS5); defaults to `host`. */
  toolset?: ChildToolset;
  /** The child's grants, already attenuated against the parent's authority by the supervisor
   *  (D-RA5). Omitted (direct/test callers) → the toolset preset's full bundle. */
  authority?: string[];
  /** Whose work this is: the account of the conversation that delegated it. Absent only on children
   *  started before accounts existed, which are looked up by that conversation. */
  accountId?: string;
  /** Model id (D-DS9); defaults to a cheaper child model. */
  model?: string;
  /** How the child identifies itself to the parent (the sender prefix on its reports). */
  label?: string;
}

/** Default child model — a delegated, bounded subtask should run cheaper than the orchestrator
 *  (D-DS9); the supervisor can override per spawn. */
const DEFAULT_CHILD_MODEL = 'deepseek/deepseek-v4.1-flash-1214';

export async function runSubagent(input: SubagentInput): Promise<void> {
  'use workflow';

  const requested = input.authority ?? authorityForToolset(input.toolset);
  const ref: RunRef = {
    threadId: input.parentThreadId,
    ...(input.accountId ? { accountId: input.accountId } : {}),
  };
  const setup = await buildSetup(
    input.model ?? DEFAULT_CHILD_MODEL,
    input.label ?? 'subagent',
    requested,
    ref,
  );
  const grants = setup.grants ?? requested;

  // Steerable run (D-DS4): fold parent→child steers (`message`) that arrive on the child's own
  // inbox thread, exactly like owner double-text steering on the conversation. The child's inbox
  // starts empty (its brief is the initial message, not a stored window), so the base exclude
  // set is empty — only what we fold.
  // Audience collapse: the child reports to the AGENT of its parent's thread; its own
  // identity (label + kind) stamps every report — attribution is who I am, not where I send.
  const parentAudience = {
    kind: 'agent',
    mailbox: { by: 'thread', threadId: input.parentThreadId },
  } as const;
  const identity: RunIdentity = {
    accountId: input.accountId ?? setup.accountId,
    name: input.label ?? 'subagent',
    kind: 'subagent',
  };
  const { text, cutOff, notes, foldedIds, reportsSent } = await streamReporter({
    // `observe` gives the child exactly-once generation spans in Langfuse, sessioned under the
    // PARENT thread so the whole delegation tree groups with the conversation that spawned it.
    model: buildTurnModel(
      setup.modelId,
      setup.testModelResponses,
      {
        functionId: 'subagent-run',
        sessionId: input.parentThreadId,
      },
      { trigger: triggerForThread(input.parentThreadId) },
      {
        kind: 'subagent',
        threadId: input.parentThreadId,
        taskId: input.childThreadId,
        ...(input.label ? { label: input.label } : {}),
      },
    ),
    instructions: setup.instructions,
    // The child's whole toolset is its grants through the SHARED builder (D-DS5) — no
    // profile-specific verbs: it has no `message` (it speaks via report text), no
    // `delegate_task` (no sub-delegation, D-DS8), no scheduling (D-SC4). `runs` scopes
    // `list_runs` to the parent's conversation (its siblings).
    tools: grantTools(grants, {
      ref,
      role: setup.role ?? 'owner',
      runsThreadId: input.parentThreadId,
      mcpTools: setup.mcpTools,
      tasks: { unattended: true },
    }),
    providerOptions: {
      anthropic: { thinking: { type: 'adaptive', display: 'omitted' }, effort: 'high' },
    },
    // The brief carries the run's STATIC cache breakpoint: it caches the whole prefix above it
    // (tools + system + task, the ~123k-token baseline) from the first generation; the loop's
    // moving breakpoint (stepHistory) covers the growing tail from step 1 on.
    messages: [
      ...(setup.familiesNote ? [{ role: 'user' as const, content: setup.familiesNote }] : []),
      {
        role: 'user',
        content: input.task,
        providerOptions: { anthropic: { cacheControl: { type: 'ephemeral' } } },
      },
    ],
    // Hard run bounds (subagent-hardening): a child never spends more than the dollar budget,
    // caching included; the step cap is the secondary backstop. See src/agent/limits.ts.
    limits: {
      stepLimit: SUBAGENT_STEP_LIMIT,
      budget: { usd: SUBAGENT_BUDGET_USD, rates: SUBAGENT_TOKEN_RATES_USD_PER_MTOK },
    },
    steering: { inboxThreadId: input.childThreadId, isGroup: false, baseExcludeIds: [] },
    // Mid-task <report> blocks deliver to the parent as they complete (memoized bus step).
    reportBlocks: { send: (text) => deliver(parentAudience, text, identity) },
  });

  // Terminal report (subagent text-unification; parsed by the shared voice layer, reporter
  // lane): the child's FINAL text IS its report. Blocks in the final text were never seen
  // by the step-boundary scan (no prepareStep follows the last step), so deliver them here,
  // then the remaining text as the report. A final containing <no-report/> delivers nothing
  // (sentinel presence means silence — working notes around the token are never delivered).
  // An empty final WITHOUT the sentinel falls back to the raw interim narration (a
  // parent-agent reads messy notes better than a placeholder; no model pass). That fallback, and
  // any report from a run that was CUT OFF, is labeled incomplete so the parent never mistakes
  // it for a finished result. If the parent `cancel_run`'d this child mid-flight (link no longer
  // `running`), SUPPRESS all terminal delivery — "it will stop reporting" must be true, not a lie. Then
  // close the link (D-DS7; `completeLink` no-ops on a cancelled link).
  const stillRunning = await linkRunningStep(input.childThreadId);
  const speech = finalizeSpeech(text, 'reporter');
  let delivered: 'text' | 'silence' | 'fallback_text' = 'silence';
  if (stillRunning) {
    for (const report of speech.reports) {
      await deliver(parentAudience, report, identity);
    }
    if (speech.final) {
      const report = cutOff ? incompleteReport(cutOff, speech.final) : speech.final;
      await deliver(parentAudience, report, identity);
      delivered = 'text';
    } else if (
      !speech.sentinel &&
      (cutOff || (speech.reports.length === 0 && reportsSent.length === 0))
    ) {
      await deliver(
        parentAudience,
        incompleteReport(cutOff ?? 'it ended without writing a report', notes),
        identity,
      );
      delivered = 'fallback_text';
    }
  }
  // Mark any folded steers answered + close the link (recording the delivery telemetry).
  await markAnsweredStep(input.childThreadId, foldedIds);
  await closeLinkStep(input.childThreadId, delivered);
}

/** Whether this child's link is still `running` — false once the parent `cancel_run`'d it, so the
 *  child suppresses its terminal report (Phase 3.2 cancel is honest). `'use step'`. */
async function linkRunningStep(childThreadId: string): Promise<boolean> {
  'use step';

  const { getRuntime } = await import('../src/runtime.js');
  const { getLinkByChildThread } = await import('../src/agent/delegation.js');
  const { db } = await getRuntime();
  const link = await getLinkByChildThread(db, childThreadId);
  return link?.status === 'running';
}

interface ChildSetup {
  instructions: string;
  familiesNote?: string | null;
  modelId: string;
  accountId?: string;
  role?: AccountRole;
  /** What the child may do now: its grants, less what its account's role doesn't allow. */
  grants?: string[];
  /** Live MCP server tool defs — discovered here only when the child holds the `mcp` grant
   *  (a host child); plain data, journals across the boundary. */
  mcpTools?: McpToolDef[];
  testModelResponses?: MockResponseDescriptor[];
}

/** Build the child's instructions + model config once, in a step. The child is told it is a
 *  delegated subagent reporting to an orchestrator (its ROLE is visible; the transport is not).
 *  Includes the full SKILLS index — a child acts on skills exactly like every other profile.
 *  When the child holds the `mcp` grant, the enabled MCP servers' tools are discovered here
 *  (journaled defs; failures log and degrade to no tools). */
async function buildSetup(
  modelId: string,
  label: string,
  requested: string[],
  ref?: RunRef,
): Promise<ChildSetup> {
  'use step';

  const { getRuntime } = await import('../src/runtime.js');
  const { promptInputs } = await import('../src/agent/instructions.js');
  const { authorityNow } = await import('../src/agent/audience.js');
  const { accountOf } = await import('../src/accounts/scope.js');
  const { configFor } = await import('../src/accounts/directory.js');
  const { buildSubagentPrompt } = await import('../src/agent/prompt.js');
  const { testModelResponses } = await import('../src/agent/turnModel.js');
  const { familiesNote } = await import('../src/families/note.js');
  const rt = await getRuntime();
  const { config, db } = rt;
  // Throws when the conversation is nobody's: the child fails without doing anything.
  const account = await accountOf(rt, ref);
  const grants = authorityNow(requested, account);
  const { who, core, skillsIndex } = await promptInputs(db, config, { kind: 'account', account });

  let mcpTools: McpToolDef[] | undefined;
  if (grants.includes('mcp')) {
    const { discoverMcpToolDefs } = await import('../src/mcp/turnTools.js');
    const { resolverFromEnv } = await import('../src/credentials/index.js');
    const { logger } = await import('../src/logger.js');
    const own = configFor(config, account);
    mcpTools = await discoverMcpToolDefs(own, resolverFromEnv() ?? undefined, (text) => {
      logger('subagent').warn('mcp notice (child run)', { text });
    });
  }

  return {
    instructions: buildSubagentPrompt(core, who, label, skillsIndex),
    familiesNote: familiesNote(config, { kind: 'account', account }),
    modelId,
    accountId: account.id,
    role: account.role,
    grants,
    mcpTools,
    testModelResponses: testModelResponses(),
  };
}

async function closeLinkStep(
  childThreadId: string,
  delivered: 'text' | 'silence' | 'fallback_text',
): Promise<void> {
  'use step';

  const { getRuntime } = await import('../src/runtime.js');
  const { completeLink } = await import('../src/agent/delegation.js');
  const { logger } = await import('../src/logger.js');
  const { db } = await getRuntime();
  // Telemetry: the child's outcome in the text-mode vocabulary — one delivery language
  // across every run profile. fallback_text = the raw-narration rescue fired.
  logger('subagent').info('child run closed', { childThreadId, delivered });
  await completeLink(db, childThreadId, 'done');
}
