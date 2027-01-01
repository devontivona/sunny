import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  dehydrateStepArguments,
  dehydrateStepReturnValue,
  hydrateStepArguments,
  hydrateStepReturnValue,
} from '@workflow/core/serialization';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { start } from 'workflow/api';
import { getWorld } from 'workflow/runtime';
import { accountsOf, appThreadId } from '../../src/accounts/index.js';
import { createLink, getLinkByChildThread } from '../../src/agent/delegation.js';
import { DelegationSupervisor } from '../../src/agent/delegationSupervisor.js';
import { appMessages, scheduleRuns, schedules } from '../../src/db/schema.js';
import { memoryPaths } from '../../src/memory/index.js';
import { runConversation } from '../../workflows/conversation.js';
import { runScheduledJob } from '../../workflows/scheduledJob.js';
import { runSubagent, type SubagentInput } from '../../workflows/subagent.js';
import { makeChannelEvent } from '../factories.js';
import {
  capturedPrompts,
  setTurnModel,
  setupTestRuntime,
  teardownTestRuntime,
  type MockResponseDescriptor,
  type TestRuntimeCtx,
} from './harness.js';

/**
 * Runs that were under way when Sunny restarted into accounts. Their journals were written by the
 * code before: inputs and setup results name no account, and a step may be waiting with arguments in
 * the old order. The journal is rewritten here as it is saved, so what replays is the old shape.
 */

const KATE = '+17193146820';
type Saved = Record<string, unknown>;
const call = (toolName: string, input: object): MockResponseDescriptor => ({
  type: 'tool-call',
  toolName,
  input: JSON.stringify(input),
});

describe('a run started before accounts existed', () => {
  let ctx: TestRuntimeCtx;
  let restore: () => void;
  /** What the old code put in a setup step's result, over what it did not. */
  let oldSetup: Saved;
  /** Old arguments, for a step that was waiting when Sunny stopped. */
  let waiting: Record<string, (args: unknown[]) => unknown[]>;
  let rewritten: string[];

  beforeEach(async () => {
    oldSetup = {};
    waiting = {};
    rewritten = [];
    const { events } = getWorld();
    const create = events.create;
    events.create = (async (runId: string, event: Saved, ...rest: unknown[]) => {
      const data = event.eventData as Saved | undefined;
      const step = String(data?.stepName ?? '')
        .split('//')
        .at(-1)!;
      if (event.eventType === 'step_completed' && /^(setupTurn|buildSetup)$/.test(step)) {
        const now = (await hydrateStepReturnValue(data!.result, runId, undefined)) as Saved;
        for (const key of ['accountId', 'role', 'grants']) delete now[key];
        data!.result = await dehydrateStepReturnValue({ ...now, ...oldSetup }, runId, undefined);
        rewritten.push(step);
      }
      if (event.eventType === 'step_created' && waiting[step]) {
        const input = (await hydrateStepArguments(data!.input, runId, undefined)) as {
          args: unknown[];
        };
        input.args = waiting[step](input.args);
        data!.input = await dehydrateStepArguments(input, runId, undefined);
        rewritten.push(step);
      }
      return (create as (...args: unknown[]) => unknown).call(events, runId, event, ...rest);
    }) as typeof events.create;
    restore = () => void (events.create = create);
    ctx = await setupTestRuntime({
      owner: { name: 'Devon', identities: ['+15551230000'] },
      family: [{ name: 'Kate', identities: [KATE] }],
    });
  });
  afterEach(async () => {
    restore();
    await teardownTestRuntime(ctx);
  });

  const profile = (id: string) => {
    const account = accountsOf(ctx.config).byId(id)!;
    const file = memoryPaths(ctx.config, { kind: 'account', account }).USER!;
    return existsSync(file) ? readFileSync(file, 'utf8') : '';
  };
  async function turn(id: string, ...model: MockResponseDescriptor[]): Promise<string> {
    const threadId = appThreadId(id);
    await ctx.store.appendInbound(
      makeChannelEvent({ channel: 'app', threadId, senderId: id, isOwner: id === 'owner' }),
    );
    setTurnModel(model);
    const run = await start(runConversation, [{ threadId }]);
    await run.returnValue;
    expect(ctx.gateway.sent.map((s) => [s.threadId, s.text])).toEqual([[threadId, 'Done.']]);
    expect(await ctx.store.hasUnansweredInbound(threadId)).toBe(false);
    return JSON.stringify(capturedPrompts().at(-1));
  }
  const done: MockResponseDescriptor = { type: 'text', text: 'Done.' };

  it.each([
    ['owner', { ownerName: 'Devon', ownerPresent: true }],
    [KATE, { ownerName: 'Devon', ownerPresent: false, subjectName: 'Kate' }],
  ])('a turn of %s finishes, as them', async (id, setup) => {
    oldSetup = setup;
    await turn(
      id,
      call('memory_write', { file: 'USER', action: 'add', content: '- likes figs' }),
      done,
    );
    expect(rewritten).toEqual(['setupTurn']);
    expect(profile(id)).toContain('likes figs');
    expect(profile(id === 'owner' ? KATE : 'owner')).not.toContain('likes figs');
  });

  it('a turn whose tool calls were waiting finishes, with those calls refused', async () => {
    oldSetup = { ownerName: 'Devon', ownerPresent: true };
    const proof = join(ctx.config.runtimeDir, 'proof');
    const scope = { who: 'Devon', unattended: false };
    const first = (n: number) => (args: unknown[]) => args.slice(0, n);
    waiting = {
      bashStep: first(1),
      recallStep: first(2),
      taskListStep: ([input]) => [scope, input],
      taskWriteStep: ([input]) => [scope, input],
      appListStep: ([input]) => ['Devon', input],
      messageStep: first(3),
      scheduleCreateStep: ([thread, args]) => [thread, true, 'Devon', args],
      cancelRunStep: ([id, thread]) => [id, thread, true, 'Devon'],
      delegateStep: ([thread, authority, args]) => [thread, authority, true, args],
    };
    const seen = await turn(
      'owner',
      call('bash', { command: `touch ${proof}` }),
      call('recall_history', { query: 'figs' }),
      call('task_list', {}),
      call('task_write', { title: 'Buy figs', status: 'suggested' }),
      call('app_list', {}),
      call('message', { recipient: 'Kate', text: 'hi' }),
      call('schedule_create', { kind: 'once', spec: '2099-01-01T00:00:00.000Z', prompt: 'p' }),
      call('cancel_run', { id: 'x' }),
      call('delegate_task', { task: 't' }),
      done,
    );
    expect(rewritten.sort()).toEqual(['setupTurn', ...Object.keys(waiting)].sort());
    expect(seen.match(/ERROR: |Delegation refused: only an owner/g)).toHaveLength(9);
    expect(existsSync(proof)).toBe(false);
    expect(await ctx.db.db.select().from(schedules)).toEqual([]);
  });

  async function job(audience: string | null, threadId = appThreadId('owner')) {
    const [schedule] = await ctx.db.db
      .insert(schedules)
      .values({
        kind: 'once',
        spec: 'x',
        prompt: 'p',
        threadId,
        timezone: 'UTC',
        audience,
        // `assignScheduleAccounts` has run by the time a run picks up again.
        accountId: audience === 'person:Kate' ? KATE : 'owner',
      })
      .returning();
    const [run] = await ctx.db.db
      .insert(scheduleRuns)
      .values({ scheduleId: schedule!.id, status: 'running' })
      .returning();
    const row = async () =>
      (await ctx.db.db.select().from(scheduleRuns).where(eq(scheduleRuns.id, run!.id)))[0]!;
    const input = { scheduleId: schedule!.id, runId: run!.id, prompt: 'p', ownerName: 'Devon' };
    return { input, row };
  }

  it.each([
    ['Devon, by name', 'owner', null, { by: 'person', person: 'Devon' }],
    ['Devon, by conversation', 'owner', null, { by: 'thread', threadId: 'imessage:owner' }],
    ['Kate, by name', KATE, 'person:Kate', { by: 'person', person: 'Kate' }],
  ] as const)('a schedule reporting to %s finishes and reports', async (_, id, stored, mailbox) => {
    const { input, row } = await job(stored);
    oldSetup = { subject: id === KATE ? 'Kate' : 'Devon' };
    setTurnModel([
      call('memory_write', { file: 'USER', action: 'add', content: '- likes figs' }),
      { type: 'text', text: 'It will rain.' },
    ]);
    const run = await start(runScheduledJob, [
      { ...input, audience: { kind: 'agent' as const, mailbox } },
    ]);
    await run.returnValue;
    expect(rewritten).toEqual(['buildSetup']);
    expect(await row()).toMatchObject({ status: 'completed', output: 'It will rain.' });
    expect(profile(id)).toContain('likes figs');
    expect(ctx.wakeCalls).toHaveLength(1);
    const reader = await ctx.store.recentWindow(ctx.wakeCalls[0]!);
    expect(reader.at(-1)!.text).toContain('It will rain.');
    const whose = mailbox.by === 'thread' ? mailbox.threadId : appThreadId(id);
    expect([whose, appThreadId(id)]).toContain(ctx.wakeCalls[0]);
  });

  it('a schedule still waiting to be set up fails, and says and changes nothing', async () => {
    const { input, row } = await job(null);
    waiting = { buildSetup: (args) => args.slice(0, 4) };
    setTurnModel([{ type: 'text', text: 'ran' }]);
    const run = await start(runScheduledJob, [
      { ...input, audience: { kind: 'agent', mailbox: { by: 'person', person: 'Devon' } } },
    ]);
    await expect(run.returnValue).rejects.toThrow(/names nobody/);
    expect(capturedPrompts()).toEqual([]);
    expect(ctx.wakeCalls).toEqual([]);
    // Left for the supervisor, which starts it again.
    expect((await row()).output).toBeNull();
    expect(await ctx.db.db.select().from(appMessages)).toEqual([]);
  });

  it('a subagent finishes and reports to the conversation that asked', async () => {
    const parentThreadId = appThreadId(KATE);
    const childThreadId = 'subagent:old';
    await createLink(ctx.db.db, {
      parentThreadId,
      childThreadId,
      task: 't',
      depth: 1,
      orchestrator: false,
    });
    oldSetup = { subject: 'Kate' };
    setTurnModel([
      call('memory_write', { file: 'USER', action: 'add', content: '- likes figs' }),
      { type: 'text', text: 'Found three.' },
    ]);
    const run = await start(runSubagent, [
      {
        childThreadId,
        parentThreadId,
        task: 't',
        authority: ['memory_read', 'memory_write'],
        ownerScope: false,
      } as Parameters<typeof runSubagent>[0],
    ]);
    await run.returnValue;
    expect(rewritten).toEqual(['buildSetup']);
    expect(profile(KATE)).toContain('likes figs');
    expect((await ctx.store.recentWindow(parentThreadId)).at(-1)!.text).toContain('Found three.');
    expect((await getLinkByChildThread(ctx.db.db, childThreadId))?.status).toBe('done');
  });

  it('a subagent still waiting to be set up is started again, and finishes', async () => {
    const parentThreadId = appThreadId('owner');
    // Before, this step was given the conversation itself, then whether it was the owner's.
    waiting = {
      buildSetup: ([model, label, grants]) => [model, label, grants, parentThreadId, true],
    };
    setTurnModel([{ type: 'text', text: 'Found three.' }]);
    const started: SubagentInput[] = [];
    const supervisor = new DelegationSupervisor(
      ctx.db.db,
      ctx.store,
      async (input) => {
        if (started.push(input) > 1) waiting = {}; // only the first was from before
        const run = await start(runSubagent, [input]);
        return { runId: run.runId, returnValue: run.returnValue };
      },
      (threadId) => ctx.wakeCalls.push(threadId),
      { cancelRun: async () => {}, restartDelaysMs: [0] },
    );
    const child = await supervisor.spawn({
      parentThreadId,
      task: 't',
      label: 'figs',
      depth: 1,
      parentAuthority: ['memory_read', 'memory_write', 'bash'],
    } as Parameters<typeof supervisor.spawn>[0]); // no account, like what is stored today
    if ('error' in child) throw new Error(child.error);
    const link = async () => (await getLinkByChildThread(ctx.db.db, child.childThreadId))!;
    await expect.poll(async () => (await link()).status, { timeout: 50_000 }).toBe('done');
    expect((await link()).restarts).toBe(1);
    expect(started.map((s) => s.accountId)).toEqual([undefined, undefined]);
    // The first one never got as far as the model.
    expect(capturedPrompts()).toHaveLength(1);
    const heard = (await ctx.store.recentWindow(parentThreadId)).filter((m) => m.role === 'user');
    expect(heard.map((m) => m.text)).toEqual([expect.stringContaining('Found three.')]);
  });
});
