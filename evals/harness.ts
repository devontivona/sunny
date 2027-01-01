import {
  accountsOf,
  appThreadId,
  initAccounts,
  OWNER_ACCOUNT_ID,
  refreshAccounts,
  signUp,
} from '../src/accounts/index.js';
import { HOME_FAMILY } from '../src/accounts/directory.js';
import {
  appMessages,
  appShares,
  apps,
  families,
  familyInvites,
  familyMembers,
  messages,
  scheduleRuns,
  threadCompactions,
} from '../src/db/schema.js';
import { finalizeSpeech } from '../src/agent/voice.js';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { start } from 'workflow/api';
import { HOST_GRANTS } from '../src/agent/audience.js';
import { runConversation } from '../workflows/conversation.js';
import { runScheduledJob } from '../workflows/scheduledJob.js';
import { stubbedHost } from './host.js';
import { ConversationStore } from '../src/gateway/store.js';
import {
  classifyTextDelivery,
  extractFinalText,
  extractInterimText,
  extractTranslatorUpdates,
} from '../src/agent/turn.js';
import type { UIMessage } from 'ai';
import { familyMemoryDir, initMemory, memoryPaths, sortedMarker } from '../src/memory/index.js';
import { claimWelcome } from '../src/accounts/welcome.js';
import { FileScheduleRegistry } from '../src/scheduler/index.js';
import { createTask, openTasks, taskPerson } from '../src/tasks/index.js';
import { createTestDb, type TestDb } from '../tests/db.js';
import { FakeGateway } from '../tests/fakes/gateway.js';
import {
  makeAssistantTurnPayload,
  makeChannelEvent,
  makeConfig,
  seedMemory,
  OWNER_THREAD,
} from '../tests/factories.js';
import { eq, sql } from 'drizzle-orm';
import type { Account } from '../src/accounts/index.js';
import type { SunnyConfig } from '../src/config/index.js';
import type { EvalCase, ToolCallRecord, Trajectory } from './types.js';

const RUNTIME_KEY = Symbol.for('sunny.runtime');
const g = globalThis as Record<symbol, unknown>;

/** The production model under test by default (design D14 — "practice like we play"). */
export const DEFAULT_MODEL_ID = 'deepseek/deepseek-v4.1-flash-1214';

/**
 * Run-level config knobs from env (grid cells): EVAL_THINKING / EVAL_EFFORT /
 * EVAL_DELIVERY / EVAL_TRANSLATOR_*. An unset (empty) var means "config default"
 * — omitted entirely, so the default cell stays byte-identical to production
 * behavior. (The PR #30 experiment knobs — promptVariant/envelope/fewshot/
 * composer — were retired when text became the default.)
 */
export function envRunConfig(env: NodeJS.ProcessEnv = process.env): Partial<SunnyConfig> {
  const rc: Partial<SunnyConfig> = {};
  if (env.EVAL_THINKING) rc.thinking = env.EVAL_THINKING as SunnyConfig['thinking'];
  if (env.EVAL_EFFORT) rc.effort = env.EVAL_EFFORT as SunnyConfig['effort'];
  // The utility (translator/backstop) model defaults to Haiku; override to measure a
  // stronger one.
  if (env.EVAL_UTILITY_MODEL) rc.utilityModelId = env.EVAL_UTILITY_MODEL;
  // The translator-history mini-axis and the translator cadence.
  if (env.EVAL_TRANSLATOR_HISTORY)
    rc.translatorHistory = env.EVAL_TRANSLATOR_HISTORY as SunnyConfig['translatorHistory'];
  // A/B the delivery design: `direct` (send all text) vs `narrated` (hidden notes + translator).
  if (env.EVAL_SPEECH_MODE) rc.speechMode = env.EVAL_SPEECH_MODE as SunnyConfig['speechMode'];
  if (env.EVAL_TRANSLATOR_N) rc.translatorEveryNSteps = Number(env.EVAL_TRANSLATOR_N);
  return rc;
}

/**
 * Behavioral eval harness (task 7.1 / agent-evals spec) — DURABLE path.
 *
 * Drives the REAL durable turn (`runConversation`) for a case in an in-process `@workflow/vitest`
 * Local World: it injects a test runtime (PGlite store + fake gateway + the case's config) on the
 * `getRuntime()` globalThis key the workflow's steps read, seeds the case's memory/conversation
 * through the real write APIs, `start()`s the workflow per input turn, awaits it, then reconstructs
 * the trajectory (tool calls, sends, `delivered`, started jobs) from the persisted D-MG9 turn for
 * the graders. The real model is selected by `modelId` (default the production model) — no model
 * mock is set, so `buildTurnModel` returns the real Anthropic provider.
 *
 * MUST run under the workflow Vitest config (`vitest.eval.config.ts`) so the `'use workflow'`
 * transform is active — `tsx` cannot run a durable workflow.
 */
export async function runEvalCase(
  c: EvalCase,
  modelId = DEFAULT_MODEL_ID,
  // Run-level knobs (thinking/effort/translator/…) win over case config:
  // case `setup.config` encodes case semantics (e.g. a tiny recentWindowSize); the
  // comparison grid must be able to force one configuration uniformly.
  runConfig: Partial<SunnyConfig> = {},
): Promise<Trajectory> {
  const tdb = await createTestDb();
  const config = makeConfig({ ...c.setup?.config, modelId, ...runConfig });
  await initAccounts(tdb.db, config);
  await initMemory(config); // create the memory tree so instruction assembly reads clean files
  const other = c.setup?.as
    ? accountsOf(config)
        .all()
        .find((a) => a.name === c.setup!.as)!
    : null;

  // Seed the captured memory core verbatim so the rebuilt system prompt matches production
  // (the core — esp. SUNNY.md conventions — shapes behavior; an empty core makes elicitation
  // rates unfaithful). Written straight to the runtime's core files (after initMemory's defaults).
  if (c.setup?.memoryCore) {
    const account = accountsOf(config).byId(OWNER_ACCOUNT_ID)!;
    const paths = memoryPaths(config, { kind: 'account', account });
    if (c.setup.memoryCore.user != null) writeFileSync(paths.USER!, c.setup.memoryCore.user);
    if (c.setup.memoryCore.sunny != null) writeFileSync(paths.SUNNY, c.setup.memoryCore.sunny);
    if (c.setup.memoryCore.index != null) writeFileSync(paths.INDEX, c.setup.memoryCore.index);
  }

  // A friend instead of the owner: their own conversation, their own role.
  const newcomer = c.setup?.newcomer;
  const phone = '+15550000003';
  const member =
    c.setup?.member || newcomer
      ? (await signUp(tdb.db, config, { identity: phone, ...(newcomer ? {} : { name: 'Ada' }) }))
          .account
      : null;
  if (newcomer?.invitedTo) {
    const family = { id: 'fam_eval', name: newcomer.invitedTo, createdBy: 'owner' };
    await tdb.db.insert(families).values(family);
    await tdb.db.insert(familyInvites).values({ familyId: family.id, phone, invitedBy: 'owner' });
    await tdb.db.insert(familyMembers).values({ familyId: family.id, accountId: 'owner' });
  }
  const person = member ?? other ?? accountsOf(config).byId(OWNER_ACCOUNT_ID)!;
  const threadId = member || other ? appThreadId(person.id) : OWNER_THREAD;
  const sender =
    member || other
      ? { channel: 'app' as const, senderId: person.id, senderName: person.name ?? undefined }
      : {};
  await seedFamilies(tdb.db, config, person.id, c.setup);
  // Once the household is in place: where memory lives depends on it.
  await seedMemory(config, c.setup?.memory ?? [], person.id);
  for (const [name, writes] of Object.entries(c.setup?.memoryOf ?? {}))
    await seedMemory(
      config,
      writes,
      accountsOf(config)
        .all()
        .find((a) => a.name === name)!.id,
    );
  const store = new ConversationStore(tdb.db, config.recentWindowSize);
  const gateway = new FakeGateway();
  if (newcomer) {
    // The app keeps what it sent, which is how a later turn knows that it already said hello.
    const send = gateway.send.bind(gateway);
    gateway.send = async (to, message, opts) => {
      const id = opts?.id ?? randomUUID();
      await tdb.db
        .insert(appMessages)
        .values({ id, threadId: to, role: 'assistant', text: message.text });
      return send(to, message, opts);
    };
  }
  // Inject the runtime the workflow's `'use step'` units read via `getRuntime()` (same seam the
  // production memo + the workflow test harness use). Delegation stays inert (no `spawnChild`
  // on this runtime), so a graded delegate_task choice never actually spawns a child.
  const fileSchedules = FileScheduleRegistry.load(config);
  const hostCalls: ToolCallRecord[] = [];
  g[RUNTIME_KEY] = Promise.resolve({
    config,
    gateway,
    store,
    db: tdb.db,
    fileSchedules,
    hostToolOverride: stubbedHost(c.setup, hostCalls),
  });

  try {
    for (const { id, ...task } of c.setup?.tasks ?? [])
      await createTask(tdb.db, 'owner', task, { id });

    // Seed prior conversation through the real store (so format drift is caught).
    let n = 0;
    for (const seed of c.setup?.conversation ?? []) {
      n += 1;
      if (seed.role === 'user') {
        await store.appendInbound(
          makeChannelEvent({
            threadId,
            messageId: `seed-${n}`,
            text: seed.text,
            senderName: seed.senderName ?? 'Devon',
            isOwner: c.setup?.isOwner ?? !member,
            ...sender,
            isGroup: c.setup?.isGroup ?? false,
          }),
        );
      } else if (seed.scratch != null || seed.sends) {
        // Rich assistant turn (scratch and/or multiple bubbles): persist a real
        // D-MG9 turn payload so history replays the exact production shape —
        // incl. the deliberately poisoned scratch-only turns of miss-chain cases.
        const sends = seed.sends ?? (seed.text ? [seed.text] : []);
        await store.appendTurn(
          threadId,
          makeAssistantTurnPayload({ scratch: seed.scratch, sends, id: `seed-${n}` }),
          sends.join('\n') || seed.text,
        );
      } else {
        await store.appendOutbound(threadId, `seed-${n}`, seed.text);
      }
    }

    // Seed REAL captured turns verbatim (fixture-from-a-trace): user turns through appendInbound,
    // assistant turns through appendTurn with their raw UIMessage payload, so the turn reconstructs
    // the EXACT production history (incl. the scratch/send_message ratio that drives elicitation).
    let f = 0;
    for (const turn of c.setup?.fixtureTurns ?? []) {
      f += 1;
      if (turn.role === 'user') {
        await store.appendInbound(
          makeChannelEvent({
            threadId,
            messageId: `fixture-${f}`,
            text: turn.text,
            isOwner: c.setup?.isOwner ?? !member,
            ...sender,
            isGroup: c.setup?.isGroup ?? false,
          }),
        );
      } else {
        await store.appendTurn(threadId, turn.payload ?? null, turn.text);
      }
    }

    const passOn = async (input: number) => {
      for (const [i, { from, text, before = 0 }] of (c.setup?.passedOn ?? []).entries())
        if (before === input)
          await store.appendRelay(threadId, {
            messageId: `passed-on-${i}`,
            channel: threadId.startsWith('app:') ? 'app' : 'imessage',
            relay: { from: { name: from }, text },
            wire: `From ${from}:\n${text}`,
            files: [],
          });
    };

    const inputs = Array.isArray(c.input) ? c.input : [c.input];
    const conversation: NonNullable<Trajectory['conversation']> = [];
    const answer = async () => {
      const before = gateway.sendCount;
      // One durable turn per input — the SAME run the gateway router starts in production.
      const run = await start(runConversation, [{ threadId }]);
      await run.returnValue;
      const row = (await store.recentWindow(threadId)).findLast((m) => m.role === 'assistant');
      const parts = (row?.payload as { parts?: { type: string; input?: unknown }[] } | null)?.parts;
      conversation.push({
        from: 'sunny',
        text: gateway.sent
          .slice(before)
          .filter((m) => m.threadId === threadId)
          .map((m) => m.text)
          .join('\n\n'),
        tools: (parts ?? [])
          .filter((p) => p.type.startsWith('tool-'))
          .map((p) => ({ name: p.type.slice('tool-'.length), input: p.input })),
      });
    };
    if (newcomer) await claimWelcome(tdb.db, member!.id);
    if (newcomer && !newcomer.typedFirst) await answer();
    for (let i = 0; i < inputs.length; i++) {
      await passOn(i);
      const ev = makeChannelEvent({
        threadId,
        messageId: `input-${i + 1}`,
        text: inputs[i]!,
        isOwner: c.setup?.isOwner ?? !member,
        ...sender,
        isGroup: c.setup?.isGroup ?? false,
      });
      await store.appendInbound(ev);
      conversation.push({ from: 'them', text: inputs[i]!, tools: [] });
      await answer();
    }

    const trajectory = await buildTrajectory(store, gateway, threadId);
    trajectory.conversation = conversation;
    if (newcomer) trajectory.savedName = accountsOf(config).byId(member!.id)?.name ?? null;
    if (c.setup?.job)
      trajectory.report = await runJob(tdb.db, config, fileSchedules, c.setup.job, person);
    const names = new Map(
      accountsOf(config)
        .all()
        .map((a) => [appThreadId(a.id), a.name]),
    );
    trajectory.passedOn = gateway.sent
      .filter((m) => m.threadId !== threadId)
      .map((m) => ({ to: names.get(m.threadId) ?? m.threadId, text: m.text }));
    trajectory.hostCalls = hostCalls;
    trajectory.files = {
      ...memoryFiles(config, person.id),
      ...(await otherRecords(tdb.db, person)),
    };
    // EVAL_DUMP_DIR: write a human-readable transcript per case run (hand sanity-checks).
    if (process.env.EVAL_DUMP_DIR) {
      await dumpTranscript(process.env.EVAL_DUMP_DIR, c.name, store, trajectory, threadId);
    }
    return trajectory;
  } finally {
    // TOMBSTONE, never delete: an abandoned (parked/hung) run's step can wake
    // minutes later and call getRuntime() — with the key ABSENT the production
    // memo boots the REAL runtime (Sendblue gateway + scheduler + the real
    // DATABASE_URL) inside the eval process (observed 2026-07-04; no sends went
    // out, but only because the process died before a scheduler tick). The
    // tombstone keeps zombies sandboxed: a fresh FakeGateway swallows any late
    // send; the torn-down store just fails their steps.
    g[RUNTIME_KEY] = Promise.resolve({
      config,
      gateway: new FakeGateway(),
      store,
      db: tdb.db,
      fileSchedules,
      hostToolOverride: stubbedHost(c.setup, []),
    });
    // Best-effort: a leaked background run holding the PGlite connection can make
    // close() hang; an abandoned world is cheaper than a stuck scorecard. The
    // escape timer stays REF'D — unref'd it can be the last live handle and the
    // process exits cleanly mid-scorecard (see withWatchdog in run.eval.test.ts).
    await Promise.race([
      tdb.teardown().catch(() => {}),
      new Promise((resolve) => setTimeout(resolve, 15_000)),
    ]);
  }
}

/** Put the case's families in place, with everyone in them. */
async function seedFamilies(
  db: TestDb['db'],
  config: SunnyConfig,
  personId: string,
  setup: EvalCase['setup'],
): Promise<void> {
  const ids = new Map<string, string>();
  for (const [n, family] of (setup?.families ?? []).entries()) {
    const isHome = family.name === HOME_FAMILY.name;
    const id = isHome ? HOME_FAMILY.id : `fam_eval${n}`;
    if (!isHome) await db.insert(families).values({ id, name: family.name });
    const memberIds = [personId];
    for (const name of family.with ?? []) {
      if (!ids.has(name)) {
        const identity = `+1555100${String(ids.size).padStart(4, '0')}`;
        ids.set(name, (await signUp(db, config, { identity, name })).account.id);
      }
      memberIds.push(ids.get(name)!);
    }
    await db
      .insert(familyMembers)
      .values(memberIds.map((accountId) => ({ familyId: id, accountId })))
      .onConflictDoNothing();
    const dir = familyMemoryDir(config.runtimeDir, id);
    mkdirSync(join(dir, 'topics'), { recursive: true });
    const notes = Object.entries(family.notes ?? {});
    for (const [topic, body] of notes) writeFileSync(join(dir, 'topics', `${topic}.md`), body);
    const index = family.index ?? notes.map(([topic]) => `- ${topic}\n`).join('');
    writeFileSync(join(dir, 'INDEX.md'), index);
    if (isHome) {
      const marker = sortedMarker(config.runtimeDir);
      mkdirSync(dirname(marker), { recursive: true });
      writeFileSync(marker, '{}');
    }
  }
  await refreshAccounts(db, config);
  for (const [n, { from, name, description = '', url }] of (setup?.sharedApps ?? []).entries()) {
    const id = `5ba7ed0${n}`;
    const owner = ids.get(from)!;
    const family = accountsOf(config).familiesOf(owner)[0]!;
    await db.insert(apps).values({ id, person: owner, name, description, url });
    await db.insert(appShares).values({ appId: id, familyId: family.id, sharedBy: owner });
  }
}

/** Run a scheduled job for them as the scheduler would. Resolves to what it reported. */
async function runJob(
  db: TestDb['db'],
  config: SunnyConfig,
  files: FileScheduleRegistry,
  job: NonNullable<NonNullable<EvalCase['setup']>['job']>,
  person: Account,
): Promise<string> {
  // Dreaming leaves the last half hour alone.
  await db.update(messages).set({ createdAt: sql`${messages.createdAt} - interval '2 hours'` });
  const dreaming = files.list(person.id).find((s) => s.label === 'dreaming')!;
  const { id, prompt, label, authority } =
    job === 'dreaming'
      ? dreaming
      : { id: randomUUID(), prompt: job.prompt, label: 'morning-summary', authority: HOST_GRANTS };
  const runId = randomUUID();
  await db.insert(scheduleRuns).values({ id: runId, scheduleId: id, status: 'running' });
  const run = await start(runScheduledJob, [
    {
      scheduleId: id,
      runId,
      accountId: person.id,
      prompt,
      ownerName: config.owner.name,
      audience: { kind: 'nobody' },
      label: label ?? undefined,
      authority: authority ?? undefined,
      model: config.modelId,
    },
  ]);
  await run.returnValue;
  const [row] = await db.select().from(scheduleRuns).where(eq(scheduleRuns.id, runId));
  return row?.output ?? '';
}

/** What later runs will read of this one besides its messages: the task list, and summaries. */
async function otherRecords(db: TestDb['db'], person: Account): Promise<Record<string, string>> {
  const open = await openTasks(db, taskPerson(person).key);
  const summaries = await db.select().from(threadCompactions);
  return {
    ...(open.length ? { tasks: open.map((t) => JSON.stringify(t)).join('\n') } : {}),
    ...(summaries.length ? { summary: summaries.map((s) => s.summary).join('\n') } : {}),
  };
}

/** Everything they and their families have in memory, by path. */
function memoryFiles(config: SunnyConfig, personId: string): Record<string, string> {
  const people = accountsOf(config);
  const own = memoryPaths(config, { kind: 'account', account: people.byId(personId)! });
  const roots = [
    ...[own.USER, own.SUNNY, own.INDEX, own.topicsDir, own.shared?.INDEX, own.shared?.topicsDir],
    ...people.familiesOf(personId).map((f) => familyMemoryDir(config.runtimeDir, f.id)),
  ].flatMap((path) => path ?? []);
  const files: Record<string, string> = {};
  for (const root of roots) {
    if (!existsSync(root)) continue;
    const found = root.endsWith('.md')
      ? [root]
      : readdirSync(root, { recursive: true, encoding: 'utf8' }).map((f) => join(root, f));
    for (const file of found)
      if (file.endsWith('.md'))
        files[relative(config.runtimeDir, file)] = readFileSync(file, 'utf8');
  }
  return files;
}

/** Render the full stored window + graded-turn verdict to EVAL_DUMP_DIR (one md per run). */
async function dumpTranscript(
  dir: string,
  caseName: string,
  store: ConversationStore,
  t: Trajectory,
  threadId: string,
): Promise<void> {
  const window = await store.recentWindow(threadId);
  const lines: string[] = [
    `# ${caseName}`,
    ``,
    `delivered=${t.delivered} recovered=${t.recovered}`,
    ``,
  ];
  for (const row of window) {
    if (row.role === 'user') {
      lines.push(`USER (${row.senderName ?? row.senderId}): ${row.text}`);
      continue;
    }
    const payload = row.payload as {
      parts?: Array<Record<string, unknown>>;
      metadata?: { delivered?: string };
    } | null;
    if (!payload?.parts) {
      lines.push(`ASSISTANT (legacy text): ${row.text}`);
      continue;
    }
    lines.push(`ASSISTANT turn:`);
    // Text-mode rows label text by position: [interim] narration at/before the last tool
    // part, [reply] (the delivered final text) after it; relayed updates are [translator].
    const textRow =
      payload.metadata?.delivered === 'text' ||
      payload.parts.some((p) => p.type === 'data-translator');
    let lastTool = -1;
    payload.parts.forEach((p, i) => {
      if (String(p.type ?? '').startsWith('tool-')) lastTool = i;
    });
    payload.parts.forEach((p, i) => {
      const type = String(p.type ?? '');
      const indent = (label: string, text: string) =>
        lines.push(`  [${label}] ${text.replace(/\n/g, `\n   ${' '.repeat(label.length)}`)}`);
      if (type === 'text') {
        indent(textRow ? (i > lastTool ? 'reply' : 'interim') : 'scratch', String(p.text ?? ''));
      } else if (type === 'data-translator') {
        indent('translator', String((p.data as { text?: string })?.text ?? ''));
      } else if (type === 'tool-send_message') {
        lines.push(
          `  → send_message(${JSON.stringify((p.input as { text?: string })?.text ?? '')})`,
        );
      } else if (type === 'tool-stay_silent') {
        lines.push(`  → stay_silent()`);
      } else if (type.startsWith('tool-')) {
        lines.push(`  → ${type.slice(5)}(${JSON.stringify(p.input ?? {}).slice(0, 200)})`);
      }
    });
  }
  mkdirSync(dir, { recursive: true });
  const slug = caseName.replace(/[^a-z0-9-]+/gi, '_');
  // One file per run: suffix with an increment to keep N>1 runs apart.
  let n = 1;
  const { existsSync } = await import('node:fs');
  while (existsSync(`${dir}/${slug}.${n}.md`)) n += 1;
  writeFileSync(`${dir}/${slug}.${n}.md`, lines.join('\n'));
}

/** Reconstruct the trajectory from the last persisted turn (D-MG9) + the fake gateway.
 *  Text-as-reply: the reply is the turn's FINAL text (sentinel-stripped), the "scratch"
 *  is the interim narration, and relayed translator updates are surfaced. */
async function buildTrajectory(
  store: ConversationStore,
  gateway: FakeGateway,
  threadId: string,
): Promise<Trajectory> {
  const window = await store.recentWindow(threadId);
  const lastTurn = [...window].reverse().find((m) => m.role === 'assistant');
  const payload = (lastTurn?.payload ?? { parts: [], metadata: {} }) as {
    parts: Array<{ type: string; input?: unknown; text?: string }>;
    metadata?: {
      delivered?: Trajectory['delivered'];
      recovered?: boolean;
      speech?: string;
      usage?: { in?: number | null; out?: number | null; cached?: number | null };
    };
  };
  const uiParts = payload.parts as unknown as UIMessage['parts'];

  const toolCalls: ToolCallRecord[] = payload.parts
    .filter((p) => p.type.startsWith('tool-'))
    .map((p) => ({ name: p.type.slice('tool-'.length), input: p.input }));

  // Under `direct` there is no hidden text: everything written was sent, so nothing is scratch.
  const interimText = payload.metadata?.speech === 'direct' ? '' : extractInterimText(uiParts);
  const scratch = interimText;
  const parsedFinal = finalizeSpeech(extractFinalText(uiParts), 'speaker');
  const finalText = parsedFinal.final;
  const translatorUpdates = extractTranslatorUpdates(uiParts).map((u) => u.text);

  const sends = gateway.texts();
  const delivered =
    payload.metadata?.delivered ??
    classifyTextDelivery(finalText, interimText, parsedFinal.sentinel);
  const u = payload.metadata?.usage;

  return {
    toolCalls,
    sends,
    delivered,
    recovered: payload.metadata?.recovered === true,
    finalText,
    scratch,
    translatorUpdates,
    interimText,
    usage: {
      inputTokens: u?.in ?? 0,
      outputTokens: u?.out ?? 0,
      cachedInputTokens: u?.cached ?? 0,
    },
  };
}
