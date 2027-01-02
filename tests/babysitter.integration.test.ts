import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OWNER_AUTHORITY } from '../src/agent/audience.js';
import { Babysitter } from '../src/agent/babysitter.js';
import { completeLink, getLinkByChildThread } from '../src/agent/delegation.js';
import { DelegationSupervisor } from '../src/agent/delegationSupervisor.js';
import type { RunHealth } from '../src/agent/runHealth.js';
import { scheduleRuns } from '../src/db/schema.js';
import { ConversationStore } from '../src/gateway/store.js';
import { ScheduledRunSupervisor } from '../src/scheduler/runSupervisor.js';
import type { ScheduledJobInput } from '../workflows/scheduledJob.js';
import type { SubagentInput } from '../workflows/subagent.js';
import { createTestDb, type TestDb } from './db.js';

const PARENT = 'imessage:owner';
const MIN = 60_000;

let tdb: TestDb;
let store: ConversationStore;
beforeEach(async () => {
  tdb = await createTestDb();
  store = new ConversationStore(tdb.db, 30);
});
afterEach(() => tdb.teardown());

/** Runs the test ends by hand. Cancelling one rejects it, as the workflow runtime does. */
function fakeRuns<I>() {
  const runs: { id: string; input: I; fail: (why: string) => void }[] = [];
  const start = vi.fn(async (input: I) => {
    let fail!: (why: string) => void;
    const returnValue = new Promise<unknown>((_, rej) => (fail = (why) => rej(new Error(why))));
    const id = `run-${runs.length + 1}`;
    runs.push({ id, input, fail });
    return { runId: id, returnValue };
  });
  const cancelRun = vi.fn(async (id: string) => runs.find((r) => r.id === id)?.fail('cancelled'));
  return { runs, start, cancelRun };
}
const readTrail = async () => '- bash: archived 1-500';
const inbox = async (thread: string) => (await store.recentWindow(thread)).map((m) => m.text);

function children() {
  const fake = fakeRuns<SubagentInput>();
  const wake = vi.fn();
  const sup = new DelegationSupervisor(tdb.db, store, fake.start, wake, {
    cancelRun: fake.cancelRun,
    readTrail,
    restartDelaysMs: [0, 0],
  });
  const spawn = async () => {
    const res = await sup.spawn({
      accountId: 'owner',
      parentThreadId: PARENT,
      task: 'archive old mail',
      label: 'mail',
      depth: 1,
      parentAuthority: OWNER_AUTHORITY,
    });
    if ('error' in res) throw new Error(res.error);
    return res.childThreadId;
  };
  return { ...fake, sup, wake, spawn };
}

describe('restarting a child', () => {
  it('starts a failed child again with its task, its permissions and what it already did', async () => {
    const c = children();
    const id = await c.spawn();
    c.runs[0]!.fail('provider down');
    await vi.waitFor(async () => {
      expect((await getLinkByChildThread(tdb.db, id))?.childRunId).toBe('run-2');
    });
    const { task, ...rest } = c.runs[1]!.input;
    const { task: firstTask, ...firstRest } = c.runs[0]!.input;
    expect(rest).toEqual(firstRest);
    expect(task).toContain(firstTask);
    expect(task).toContain('provider down');
    expect(task).toContain('archived 1-500');
    expect(await inbox(PARENT)).toEqual([]); // nothing to bother anyone with
  });

  it('gives up after two restarts and tells the parent once', async () => {
    const c = children();
    const id = await c.spawn();
    for (let n = 0; n < 3; n++) {
      await vi.waitFor(async () => {
        expect((await getLinkByChildThread(tdb.db, id))?.childRunId).toBe(`run-${n + 1}`);
      });
      await new Promise((r) => setTimeout(r, 20));
      c.runs[n]!.fail('provider down');
    }
    await vi.waitFor(() => expect(c.wake).toHaveBeenCalledWith(PARENT));
    expect((await getLinkByChildThread(tdb.db, id))?.status).toBe('failed');
    expect(c.start).toHaveBeenCalledTimes(3);
    const texts = await inbox(PARENT);
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain('after 2 automatic restart(s)');
    // The later attempts still carry the original brief once, not a brief within a brief.
    expect(c.runs[2]!.input.task.match(/\[RESTARTED/g)).toHaveLength(1);
  });

  it('cancels a hung run before replacing it, and ignores the news of its end', async () => {
    const c = children();
    const id = await c.spawn();
    await c.sup.recover(id, 'run-1', 'one step hung', { hung: true });
    expect(c.cancelRun).toHaveBeenCalledWith('run-1');
    await new Promise((r) => setTimeout(r, 30));
    expect(c.start).toHaveBeenCalledTimes(2);
    expect(await getLinkByChildThread(tdb.db, id)).toMatchObject({
      status: 'running',
      childRunId: 'run-2',
      restarts: 1,
    });
  });

  it('never runs two at once: no restart if the hung run cannot be cancelled', async () => {
    const c = children();
    const id = await c.spawn();
    c.cancelRun.mockRejectedValue(new Error('db down'));
    await c.sup.recover(id, 'run-1', 'one step hung', { hung: true });
    expect(c.start).toHaveBeenCalledTimes(1);
    expect((await getLinkByChildThread(tdb.db, id))?.status).toBe('failed');
  });

  it('does not bring back a child that was cancelled on purpose', async () => {
    const c = children();
    const id = await c.spawn();
    await completeLink(tdb.db, id, 'cancelled');
    c.runs[0]!.fail('cancelled');
    await new Promise((r) => setTimeout(r, 50));
    expect(c.start).toHaveBeenCalledTimes(1);
    expect(await inbox(PARENT)).toEqual([]);
  });
});

function scheduled() {
  const fake = fakeRuns<ScheduledJobInput>();
  const report = vi.fn(async (_a: unknown, _i: unknown, _text: string) => {});
  const sup = new ScheduledRunSupervisor({
    db: tdb.db,
    start: fake.start,
    attach: () => new Promise(() => {}),
    cancelRun: fake.cancelRun,
    readTrail,
    report,
    restartDelaysMs: [0, 0],
  });
  const fire = async (scheduleId: string = randomUUID()) => {
    const [row] = await tdb.db
      .insert(scheduleRuns)
      .values({ scheduleId, status: 'running' })
      .returning();
    await sup.dispatch({
      scheduleId,
      runId: row!.id,
      prompt: 'remind about the dentist',
      ownerName: 'Owner',
      audience: { kind: 'agent', mailbox: { by: 'thread', threadId: PARENT } },
    });
    return row!.id;
  };
  const row = async (id: string) =>
    (await tdb.db.select().from(scheduleRuns).where(eq(scheduleRuns.id, id)))[0]!;
  const failAll = async (id: string, from: number) => {
    for (let n = from; n < from + 3; n++) {
      await vi.waitFor(async () => expect((await row(id)).wdkRunId).toBe(`run-${n + 1}`));
      await new Promise((r) => setTimeout(r, 20));
      fake.runs[n]!.fail('provider down');
    }
    await vi.waitFor(async () => expect((await row(id)).status).toBe('failed'));
  };
  return { ...fake, sup, report, fire, row, failAll };
}

describe('scheduled runs', () => {
  it('restarts a failed run, then records and reports it when that does not help', async () => {
    const s = scheduled();
    const id = await s.fire();
    await s.failAll(id, 0);
    expect(s.runs[1]!.input.prompt).toContain('remind about the dentist');
    expect((await s.row(id)).error).toContain('provider down');
    await vi.waitFor(() => expect(s.report).toHaveBeenCalledTimes(1));
    expect(s.report.mock.calls[0]![2]).toContain('remind about the dentist');
  });

  it('reports a schedule that keeps failing once, not every time it fires', async () => {
    const s = scheduled();
    const scheduleId = randomUUID();
    await s.failAll(await s.fire(scheduleId), 0);
    await s.failAll(await s.fire(scheduleId), 3);
    await new Promise((r) => setTimeout(r, 30));
    expect(s.report).toHaveBeenCalledTimes(1);
  });

  it('closes old rows that no run can be found for', async () => {
    const s = scheduled();
    const old = { scheduleId: randomUUID(), status: 'running', firedAt: new Date('2026-06-17') };
    const [row] = await tdb.db.insert(scheduleRuns).values(old).returning();
    await s.sup.reattach();
    expect((await s.row(row!.id)).status).toBe('failed');
  });
});

describe('Babysitter', () => {
  const setup = (health: (now: number) => Partial<RunHealth>) => {
    const c = children();
    const s = scheduled();
    const requeue = vi.fn(async () => {});
    let now = Date.now();
    const sitter = new Babysitter({
      db: tdb.db,
      store,
      wake: c.wake,
      children: c.sup,
      scheduled: s.sup,
      requeue,
      readHealth: async () => ({
        status: 'running',
        lastActivityAt: now,
        queued: true,
        steps: 40,
        ...health(now),
      }),
    });
    const sweep = (at: number) => sitter.sweep((now = at));
    return { c, s, requeue, sweep };
  };

  it('puts a dropped run back on the queue, and restarts it if that changes nothing', async () => {
    const t0 = Date.now();
    const { c, requeue, sweep } = setup(() => ({ queued: false, lastActivityAt: t0 }));
    await c.spawn();
    await sweep(t0 + 3 * MIN);
    expect(requeue).toHaveBeenCalledWith('run-1');
    expect(c.start).toHaveBeenCalledTimes(1);
    await sweep(t0 + 4 * MIN);
    await vi.waitFor(() => expect(c.start).toHaveBeenCalledTimes(2));
    expect(requeue).toHaveBeenCalledTimes(1);
  });

  it('sends a slow child one time check per half hour', async () => {
    const t0 = Date.now();
    const { c, sweep } = setup(() => ({}));
    const id = await c.spawn();
    for (const m of [10, 31, 32, 45, 62]) await sweep(t0 + m * MIN);
    const checks = await inbox(id);
    expect(checks).toHaveLength(2);
    expect(checks[0]).toContain('working for 31 minutes');
    expect(await inbox(PARENT)).toEqual([]);
  });

  it('tells the parent about an endless command once, and leaves it running', async () => {
    const t0 = Date.now();
    const { c, sweep } = setup(() => ({
      lastActivityAt: t0,
      activeStep: { id: 's1', name: 'bashStep', since: t0 },
    }));
    const id = await c.spawn();
    for (const m of [21, 22, 40]) await sweep(t0 + m * MIN);
    const texts = await inbox(PARENT);
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain(id);
    expect(c.cancelRun).not.toHaveBeenCalled();
  });

  it('restarts a hung scheduled run', async () => {
    const t0 = Date.now();
    const { s, sweep } = setup(() => ({
      lastActivityAt: t0,
      activeStep: { id: 's1', name: 'mcpCallStep', since: t0 },
    }));
    await s.fire();
    await sweep(t0 + 16 * MIN);
    await vi.waitFor(() => expect(s.start).toHaveBeenCalledTimes(2));
    expect(s.cancelRun).toHaveBeenCalledWith('run-1');
  });
});
