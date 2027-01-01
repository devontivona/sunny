import { openTasks } from '../../src/tasks/index.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { start } from 'workflow/api';
import { runScheduledJob } from '../../workflows/scheduledJob.js';
import { runConversation } from '../../workflows/conversation.js';
import { FileScheduleRegistry } from '../../src/scheduler/index.js';
import { messages, schedules, scheduleRuns } from '../../src/db/schema.js';
import {
  capturedPrompts,
  setTurnModel,
  setupTestRuntime,
  teardownTestRuntime,
  type TestRuntimeCtx,
} from './harness.js';
import { claimThread } from '../../src/accounts/index.js';
import { setSpendSink, type SpendRecord } from '../../src/spend/record.js';
import { makeChannelEvent } from '../factories.js';
import { AppGateway } from '../../src/app-channel/gateway.js';
import { appPerson } from '../../src/app-channel/people.js';
import { appDevices } from '../../src/db/schema.js';
import { MultiChannelGateway } from '../../src/gateway/multiChannel.js';
import { sendblueDmThreadId } from '../../src/gateway/threadId.js';

/**
 * `runScheduledJob` against a real in-process WDK Local World (durable-subagents task 10.2;
 * run-audiences D-RA2/D-RA15; unified-voice-layer audience collapse). A `nobody` audience
 * (nightly consolidation) records its result and wakes nothing (structurally silent — the
 * 2am-text fix). An `agent` audience REPORTS through the bus to its mailbox's conversation
 * loop — the OWNER's, or a FAMILY member's (family-correct), never a gateway send.
 */
describe('runScheduledJob (workflow integration — real Local World)', () => {
  let ctx: TestRuntimeCtx;
  afterEach(async () => {
    if (ctx) await teardownTestRuntime(ctx);
  });

  async function seedScheduleRun(audience?: string): Promise<{ runId: string }> {
    const [sched] = await ctx.db.db
      .insert(schedules)
      .values({
        kind: 'cron',
        spec: '0 3 * * *',
        prompt: 'consolidate memory',
        accountId: 'owner',
        threadId: 'imessage:owner',
        timezone: 'America/Denver',
        audience: audience ?? null,
        active: true,
      })
      .returning();
    const [run] = await ctx.db.db
      .insert(scheduleRuns)
      .values({ scheduleId: sched!.id, status: 'running' })
      .returning();
    return { runId: run!.id };
  }

  it('silent: records the result but sends nothing (the 2am fix)', async () => {
    ctx = await setupTestRuntime();
    const { runId } = await seedScheduleRun('nobody');
    setTurnModel([{ type: 'text', text: 'tidied 3 facts' }]);

    const run = await start(runScheduledJob, [
      {
        scheduleId: 's',
        runId,
        accountId: 'owner',
        prompt: 'consolidate memory',
        ownerName: 'Devon',
        audience: { kind: 'nobody' },
      },
    ]);
    await run.returnValue;
    expect(await run.status).toBe('completed');

    expect(ctx.gateway.sendCount).toBe(0); // nobody-audience → no 2am text
    const [row] = await ctx.db.db
      .select()
      .from(scheduleRuns)
      .where(eq(scheduleRuns.id, runId));
    expect(row?.status).toBe('completed'); // result still recorded
    expect(row?.output).toBe('tidied 3 facts');
  });

  it.each([
    {
      name: 'resumes after an output cutoff and records the finished report',
      after: [{ type: 'text' as const, text: 'tidied 3 facts' }],
      check: (out: string) => expect(out).toBe('tidied 3 facts'),
    },
    {
      name: 'records INCOMPLETE when the resume is cut off too',
      after: [],
      check: (out: string) => {
        expect(out).toContain('INCOMPLETE');
        expect(out).toContain('tidied 1');
      },
    },
  ])('$name', async ({ after, check }) => {
    ctx = await setupTestRuntime();
    const { runId } = await seedScheduleRun('nobody');
    setTurnModel([{ type: 'text', text: 'tidied 1', finishReason: 'length' }, ...after]);

    const run = await start(runScheduledJob, [
      {
        scheduleId: 's',
        runId,
        accountId: 'owner',
        prompt: 'consolidate memory',
        ownerName: 'Devon',
        audience: { kind: 'nobody' },
      },
    ]);
    await run.returnValue;
    expect(await run.status).toBe('completed');
    const [row] = await ctx.db.db.select().from(scheduleRuns).where(eq(scheduleRuns.id, runId));
    check(row?.output ?? '');
  });

  it('one speaker (D-VL1): a delivering run REPORTS to its thread — attributed inbound + wake, no gateway send', async () => {
    ctx = await setupTestRuntime();
    const { runId } = await seedScheduleRun();
    setTurnModel([{ type: 'text', text: 'reminder due: call mom at 6pm' }]);

    const run = await start(runScheduledJob, [
      {
        scheduleId: 's',
        runId,
        accountId: 'owner',
        prompt: 'remind me',
        ownerName: 'Devon',
        audience: { kind: 'agent', mailbox: { by: 'thread', threadId: 'imessage:owner' } },
        label: 'call-mom',
      },
    ]);
    await run.returnValue;
    expect(await run.status).toBe('completed');

    // The run itself never speaks to a human: its report lands as an attributed inbound on
    // the audience thread and the thread's run-supply is woken for the mediating relay turn.
    expect(ctx.gateway.sendCount).toBe(0);
    const window = await ctx.store.recentWindow('imessage:owner');
    const report = window.find(
      (m) => m.role === 'user' && m.text.includes('call-mom (scheduled): reminder due: call mom at 6pm'),
    );
    expect(report).toBeTruthy();
    expect(await ctx.store.hasUnansweredInbound('imessage:owner')).toBe(true);
    expect(ctx.wakeCalls).toContain('imessage:owner');
  });

  it('sentinel: a <no-report/> final wakes nothing but records the raw output (reporter lane)', async () => {
    // The pathology-1 shape (2026-07-13): working notes + the silence token. Presence means
    // silence — no report is appended, no relay turn wakes; the raw text still lands in
    // schedule_runs for inspection.
    ctx = await setupTestRuntime();
    const { runId } = await seedScheduleRun();
    const rawFinal = 'All four sources checked; nothing new.\n\n<no-report/>';
    setTurnModel([{ type: 'text', text: rawFinal }]);

    const run = await start(runScheduledJob, [
      {
        scheduleId: 's',
        runId,
        accountId: 'owner',
        prompt: 'heartbeat',
        ownerName: 'Devon',
        audience: { kind: 'agent', mailbox: { by: 'thread', threadId: 'imessage:owner' } },
        label: 'heartbeat',
      },
    ]);
    await run.returnValue;
    expect(await run.status).toBe('completed');

    expect(ctx.gateway.sendCount).toBe(0); // nothing delivered
    expect(ctx.wakeCalls).not.toContain('imessage:owner'); // no relay turn
    const window = await ctx.store.recentWindow('imessage:owner');
    expect(window.some((m) => m.text.includes('(scheduled)'))).toBe(false); // no report appended
    const [row] = await ctx.db.db
      .select()
      .from(scheduleRuns)
      .where(eq(scheduleRuns.id, runId));
    expect(row?.status).toBe('completed');
    expect(row?.output).toBe(rawFinal); // raw text (sentinel included) still recorded
  });

  it('family-correct: a schedule fired for a family member reports to THEIR thread, not the owner', async () => {
    ctx = await setupTestRuntime({ family: [{ name: 'Kate', identities: ['+17193146820'] }] });
    const { runId } = await seedScheduleRun();
    const kateThread = 'sendblue:owner:kate';
    await claimThread(ctx.db.db, kateThread, '+17193146820');
    setTurnModel([{ type: 'text', text: 'Leo is due for a feed 🍼' }]);

    const run = await start(runScheduledJob, [
      {
        scheduleId: 's',
        runId,
        accountId: '+17193146820',
        prompt: 'check on Leo',
        ownerName: 'Devon',
        audience: { kind: 'agent', mailbox: { by: 'thread', threadId: kateThread } },
        label: 'leo-feed',
      },
    ]);
    await run.returnValue;

    // The report woke Kate's conversation loop, not the owner's, and nothing gateway-sent.
    expect(ctx.gateway.sendCount).toBe(0);
    const window = await ctx.store.recentWindow(kateThread);
    expect(
      window.some((m) => m.role === 'user' && m.text.includes('leo-feed (scheduled): Leo is due')),
    ).toBe(true);
    expect(ctx.wakeCalls).toContain(kateThread);
    expect(ctx.wakeCalls).not.toContain('imessage:owner');
  });

  it('signed in to the app: the report and a relay both go there instead of to text', async () => {
    const kate = '+17193146820';
    const text = sendblueDmThreadId('+15550000009', kate);
    ctx = await setupTestRuntime({ family: [{ name: 'Kate', identities: [kate] }] });
    const app = new AppGateway({
      config: ctx.config,
      store: ctx.store,
      db: ctx.db.db,
      push: async () => [],
    });
    const runtime = (await (globalThis as Record<symbol, unknown>)[
      Symbol.for('sunny.runtime')
    ]) as Record<string, unknown>;
    runtime.gateway = new MultiChannelGateway(ctx.gateway, { app });
    const appThread = appPerson(ctx.config, kate)!.threadId;
    await ctx.db.db
      .insert(appDevices)
      .values({ identity: kate, pushToken: 't', lastSeenAt: new Date() });
    await ctx.store.appendInbound(
      makeChannelEvent({ threadId: text, senderId: kate, senderName: 'Kate', isOwner: false }),
    );
    const fire = async (audience: Parameters<typeof runScheduledJob>[0]['audience']) => {
      const { runId } = await seedScheduleRun();
      const run = await start(runScheduledJob, [
        { scheduleId: 's', runId, accountId: 'owner', prompt: 'p', ownerName: 'Devon', label: 'leo', audience },
      ]);
      await run.returnValue;
    };

    setTurnModel([{ type: 'text', text: 'Leo is due for a feed' }]);
    await fire({ kind: 'agent', mailbox: { by: 'person', person: 'Kate' } });
    expect(ctx.wakeCalls).toEqual([appThread]);

    setTurnModel([
      {
        type: 'tool-call',
        toolName: 'message',
        input: JSON.stringify({ recipient: 'Kate', text: 'Bins go out tonight' }),
      },
      { type: 'text', text: 'done' },
    ]);
    await fire({ kind: 'nobody' });
    expect((await app.history(appThread, 10)).map((m) => m.text)).toEqual([
      'From Devon:\nBins go out tonight',
    ]);
    expect(ctx.gateway.sendCount).toBe(0);
  });

  it('audience: a nobody-audience run can deliberately fan out to a roster member (message is its only voice)', async () => {
    ctx = await setupTestRuntime({ family: [{ name: 'Kate', identities: ['+17193146820'] }] });
    const { runId } = await seedScheduleRun('nobody');
    const kateThread = 'sendblue:owner:kate';
    await ctx.store.appendInbound(
      makeChannelEvent({ threadId: kateThread, senderId: '+17193146820', senderName: 'Kate', isOwner: false }),
    );
    setTurnModel([
      {
        type: 'tool-call',
        toolName: 'message',
        input: JSON.stringify({ recipient: 'Kate', text: 'Household heads-up: bins go out tonight' }),
      },
      { type: 'text', text: 'briefed the household' },
    ]);

    const run = await start(runScheduledJob, [
      {
        scheduleId: 's',
        runId,
        accountId: 'owner',
        prompt: 'brief the household',
        ownerName: 'Devon',
        audience: { kind: 'nobody' },
      },
    ]);
    await run.returnValue;
    expect(await run.status).toBe('completed');

    // The deliberate fan-out reached Kate exactly once; the terminal result was recorded, not sent.
    const fanOuts = ctx.gateway.sent.filter(
      (s) => s.text === 'From Devon:\nHousehold heads-up: bins go out tonight',
    );
    expect(fanOuts).toHaveLength(1);
    expect(fanOuts[0]?.threadId).toBe(kateThread);
    expect(ctx.gateway.sent.some((s) => s.text === 'briefed the household')).toBe(false);
  });

  it('media by path (D-VL9): a scheduled run holds no send_image — produced files ride the report', async () => {
    // The reporter voice block tells the run to put media paths in its report; the mediating
    // conversation turn owns send_image. Structurally: the report text (with the path) is
    // appended, and nothing with an attachment ever reaches the gateway from the run.
    ctx = await setupTestRuntime();
    const { runId } = await seedScheduleRun();
    setTurnModel([{ type: 'text', text: 'Daily chart ready at /tmp/chart.png (up 3% WoW).' }]);

    const run = await start(runScheduledJob, [
      {
        scheduleId: 's',
        runId,
        accountId: 'owner',
        prompt: 'produce the daily chart',
        ownerName: 'Devon',
        audience: { kind: 'agent', mailbox: { by: 'thread', threadId: 'imessage:owner' } },
        label: 'daily-chart',
      },
    ]);
    await run.returnValue;
    expect(await run.status).toBe('completed');

    expect(ctx.gateway.sent.some((s) => s.attachment)).toBe(false);
    const window = await ctx.store.recentWindow('imessage:owner');
    expect(
      window.some((m) => m.text.includes('daily-chart (scheduled): Daily chart ready at /tmp/chart.png')),
    ).toBe(true);
  });

  it('authority: a run endowed host grants can act on the host (bash) — the craft-tagging gap', async () => {
    ctx = await setupTestRuntime();
    const { runId } = await seedScheduleRun();
    setTurnModel([
      {
        type: 'tool-call',
        toolName: 'bash',
        input: JSON.stringify({ command: 'echo tagged-3-docs' }),
      },
      { type: 'text', text: 'Tagged 3 docs.' },
    ]);

    const run = await start(runScheduledJob, [
      {
        scheduleId: 's',
        runId,
        accountId: 'owner',
        prompt: 'run the daily tagging job',
        ownerName: 'Devon',
        audience: { kind: 'agent', mailbox: { by: 'thread', threadId: 'imessage:owner' } },
        authority: ['file_read', 'memory_read', 'bash', 'file_write'],
      },
    ]);
    await run.returnValue;
    expect(await run.status).toBe('completed'); // the bash tool existed and the call succeeded

    // The result rides the report path (no direct gateway send).
    expect(ctx.gateway.sendCount).toBe(0);
    const window = await ctx.store.recentWindow('imessage:owner');
    expect(window.some((m) => m.text.includes('(scheduled): Tagged 3 docs.'))).toBe(true);
  });

  it('authority: the web grant reads the web without a shell, and never this network', async () => {
    ctx = await setupTestRuntime();
    const { runId } = await seedScheduleRun('nobody');
    setTurnModel([
      {
        type: 'tool-call',
        toolName: 'web_fetch',
        input: JSON.stringify({ url: 'http://2130706433:5544/' }), // 127.0.0.1
      },
      { type: 'text', text: 'Could not open it.' },
    ]);

    const run = await start(runScheduledJob, [
      {
        scheduleId: 's',
        runId,
        accountId: 'owner',
        prompt: 'check that page',
        ownerName: 'Devon',
        audience: { kind: 'nobody' },
        authority: ['web'],
      },
    ]);
    await run.returnValue;
    expect(await run.status).toBe('completed');
    expect(JSON.stringify(capturedPrompts().at(-1))).toContain('not on the public internet');
  });

  it('dreaming shape: one account, no shell, and only that account’s chats in the digest', async () => {
    ctx = await setupTestRuntime({ family: [{ name: 'Kate', identities: ['+17193146820'] }] });
    const kateThread = 'sendblue:owner:kate';
    await ctx.store.appendInbound(
      makeChannelEvent({ messageId: 'gift', text: 'the gift is a canoe' }),
    );
    await ctx.store.appendInbound(
      makeChannelEvent({
        threadId: kateThread,
        senderId: '+17193146820',
        senderName: 'Kate',
        isOwner: false,
        text: 'my quilt class is on Tuesdays',
      }),
    );
    await claimThread(ctx.db.db, kateThread, '+17193146820');
    await ctx.db.db.update(messages).set({ createdAt: new Date(Date.now() - 86_400_000) });
    const { runId } = await seedScheduleRun('nobody');
    // Only the builtin may dream, so this has to be it.
    const runtime = (await (globalThis as Record<symbol, unknown>)[
      Symbol.for('sunny.runtime')
    ]) as Record<string, unknown>;
    const files = FileScheduleRegistry.load(ctx.config);
    runtime.fileSchedules = files;
    const dreaming = files.list('+17193146820').find((f) => f.label === 'dreaming')!;
    setTurnModel([
      { type: 'tool-call', toolName: 'dream_digest', input: '{}' },
      {
        type: 'tool-call',
        toolName: 'dream_advance',
        // Devon's conversation, from Kate's dream.
        input: JSON.stringify({ thread: 'sendblue:owner:contact', message: 'gift' }),
      },
      { type: 'text', text: 'dream: idle' },
    ]);
    const run = await start(runScheduledJob, [
      {
        scheduleId: dreaming.id,
        runId,
        accountId: '+17193146820',
        prompt: 'Dream.',
        ownerName: 'Devon',
        audience: { kind: 'nobody' },
        authority: ['memory_read', 'memory_write', 'dream'],
      },
    ]);
    await run.returnValue;
    expect(await run.status).toBe('completed');
    const digest = JSON.stringify(capturedPrompts()[1]);
    expect(digest).toContain('quilt class');
    expect(digest).not.toContain('canoe');
    expect(JSON.stringify(capturedPrompts()[2])).toContain('refused: no message');
    expect(ctx.gateway.sendCount).toBe(0);
    const [row] = await ctx.db.db.select().from(scheduleRuns).where(eq(scheduleRuns.id, runId));
    expect(row?.output).toBe('dream: idle');
  });

  it('records what the run cost, under its own name, through the real model transport', async () => {
    ctx = await setupTestRuntime();
    const { runId } = await seedScheduleRun();
    setTurnModel([]); // no script: the real OpenRouter model, over a fake network
    const event = (data: object) => `data: ${JSON.stringify(data)}\n\n`;
    const sse = [
      event({
        type: 'message_start',
        message: { id: 'msg_1', model: 'm', usage: { input_tokens: 9, output_tokens: 0 } },
      }),
      event({
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: '' },
      }),
      event({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } }),
      event({ type: 'content_block_stop', index: 0 }),
      event({
        type: 'message_delta',
        delta: { stop_reason: 'end_turn' },
        usage: { input_tokens: 9, output_tokens: 1, cost: 0.0042 },
      }),
      event({ type: 'message_stop' }),
    ].join('');
    vi.stubEnv('OPENROUTER_API_KEY', 'test-key');
    vi.stubGlobal(
      'fetch',
      async () =>
        new Response(sse, {
          headers: { 'content-type': 'text/event-stream', 'x-generation-id': 'gen-1' },
        }),
    );
    const records: SpendRecord[] = [];
    setSpendSink((r) => records.push(r));
    try {
      const run = await start(runScheduledJob, [
        {
          scheduleId: 'sched-1',
          runId,
          accountId: 'owner',
          prompt: 'Say ok.',
          ownerName: 'Devon',
          label: 'morning-news',
          audience: { kind: 'agent', mailbox: { by: 'person', person: 'Devon' } },
        },
      ]);
      await run.returnValue;
      expect(records).toMatchObject([
        {
          costUsd: 0.0042,
          generationId: 'gen-1',
          feature: 'scheduled-job',
          source: {
            kind: 'scheduled',
            taskId: 'sched-1',
            label: 'morning-news',
            person: 'owner',
          },
        },
      ]);
    } finally {
      setSpendSink(undefined);
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });

  it('tasks: an unattended run only suggests, and to its own account, whoever hears about it', async () => {
    ctx = await setupTestRuntime();
    const write = (input: object) => ({
      type: 'tool-call' as const,
      toolName: 'task_write',
      input: JSON.stringify(input),
    });
    const fire = async (audience: 'nobody' | 'owner') => {
      const { runId } = await seedScheduleRun('nobody');
      const run = await start(runScheduledJob, [
        {
          scheduleId: 's',
          runId,
          accountId: 'owner',
          prompt: 'Look for work.',
          ownerName: 'Devon',
          audience:
            audience === 'nobody'
              ? { kind: 'nobody' }
              : { kind: 'agent', mailbox: { by: 'person', person: ctx.config.owner.name } },
          authority: ['memory_read', 'memory_write'],
        },
      ]);
      await run.returnValue;
    };
    setTurnModel([
      write({ title: 'Renew the domain', status: 'in_progress' }),
      { type: 'text', text: '<no-report/>' },
    ]);
    await fire('owner');
    setTurnModel([
      write({ title: 'Vote the proxy' }),
      { type: 'text', text: 'dream: idle' },
    ]);
    await fire('nobody');
    const open = await openTasks(ctx.db.db, 'owner');
    expect(open.map((t) => [t.title, t.status]).sort()).toEqual([
      ['Renew the domain', 'suggested'],
      ['Vote the proxy', 'suggested'],
    ]);
  });

  it('proactive fan-out (D-RA10): a delivering scheduled run can message a roster member via the bus', async () => {
    ctx = await setupTestRuntime({ family: [{ name: 'Kate', identities: ['+17193146820'] }] });
    const { runId } = await seedScheduleRun();
    const kateThread = 'sendblue:owner:kate';
    // Give Kate an existing DM so the roster resolution finds her bound thread.
    await ctx.store.appendInbound(
      makeChannelEvent({ threadId: kateThread, senderId: '+17193146820', senderName: 'Kate', isOwner: false }),
    );
    setTurnModel([
      {
        type: 'tool-call',
        toolName: 'message',
        input: JSON.stringify({ recipient: 'Kate', text: 'Reminder: Leo feed 🍼' }),
      },
      { type: 'text', text: '' },
    ]);

    const run = await start(runScheduledJob, [
      {
        scheduleId: 's',
        runId,
        accountId: 'owner',
        prompt: 'remind Kate about the feed',
        ownerName: 'Devon',
        audience: { kind: 'agent', mailbox: { by: 'thread', threadId: 'imessage:owner' } },
      },
    ]);
    await run.returnValue;
    expect(await run.status).toBe('completed');

    const toKate = ctx.gateway.sent.find((s) => s.threadId === kateThread);
    expect(toKate?.text).toBe('From Devon:\nReminder: Leo feed 🍼'); // proactively reached Kate via the message tool
    expect((await ctx.store.recentWindow(kateThread)).at(-1)).toMatchObject({ senderId: 'relay' });
  });

  it('relay chain (D-VL1): scheduled report → woken conversation turn → the RELAY speaks to the human', async () => {
    // End-to-end one-speaker mechanics: the scheduled run reports; a normal conversation turn
    // (production: started by the router on wake) mediates it; only THAT turn's reply reaches
    // the gateway — and it answers the human, marking the report answered.
    ctx = await setupTestRuntime();
    const { runId } = await seedScheduleRun();
    setTurnModel([{ type: 'text', text: 'Mercury flags an uncashed $113.79 check, 20 days old.' }]);
    const run = await start(runScheduledJob, [
      {
        scheduleId: 's',
        runId,
        accountId: 'owner',
        prompt: 'heartbeat',
        ownerName: 'Devon',
        audience: { kind: 'agent', mailbox: { by: 'thread', threadId: 'imessage:owner' } },
        label: 'heartbeat',
      },
    ]);
    await run.returnValue;
    expect(ctx.gateway.sendCount).toBe(0);
    expect(ctx.wakeCalls).toContain('imessage:owner');

    // The woken relay turn replies in voice; its text is the ONLY thing the human receives.
    setTurnModel([
      { type: 'text', text: 'Heads up — a $113.79 check from the old account is still uncashed. Want me to chase it?' },
    ]);
    const relay = await start(runConversation, [{ threadId: 'imessage:owner' }]);
    await relay.returnValue;
    expect(await relay.status).toBe('completed');

    expect(ctx.gateway.texts()).toEqual([
      'Heads up — a $113.79 check from the old account is still uncashed. Want me to chase it?',
    ]);
    expect(await ctx.store.hasUnansweredInbound('imessage:owner')).toBe(false); // report consumed
  });
});
