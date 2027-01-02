import { sql } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getRun, start } from 'workflow/api';
import { deleteAccount, finishErasures } from '../../src/accounts/erase.js';
import { appThreadId, signUp } from '../../src/accounts/index.js';
import { accounts, messages } from '../../src/db/schema.js';
import { runConversation } from '../../workflows/conversation.js';
import { makeChannelEvent } from '../factories.js';
import {
  setTurnModel,
  setupTestRuntime,
  teardownTestRuntime,
  type TestRuntimeCtx,
} from './harness.js';

/** Deleting an account in the middle of a turn, with the real workflow engine finding its runs. */
describe('deleting an account mid-turn', () => {
  let ctx: TestRuntimeCtx;
  afterEach(() => teardownTestRuntime(ctx));

  const PARTS = ['stream_chunks', 'events', 'steps', 'hooks', 'waits'];

  it('stops their run, says nothing more, and erases only its records', async () => {
    ctx = await setupTestRuntime({ speechMode: 'direct' });
    const { db } = ctx.db;
    // In production the engine keeps its records here; in tests it uses files.
    await db.execute(sql`create schema workflow`);
    await db.execute(sql`create table workflow.workflow_runs (id text)`);
    await db.execute(sql`create schema graphile_worker`);
    await db.execute(
      sql`create table graphile_worker._private_jobs (payload json, locked_at timestamptz)`,
    );
    for (const part of PARTS)
      await db.execute(
        sql`create table ${sql.raw(`workflow.workflow_${part}`)} (run_id text, status text)`,
      );

    const ids: string[] = [];
    const turns: string[] = [];
    for (const name of ['Ada', 'Bo']) {
      const identity = `+1555000000${ids.length + 3}`;
      const { account } = await signUp(db, ctx.config, { identity, name });
      ids.push(account.id);
      const threadId = appThreadId(account.id);
      await ctx.store.appendInbound(
        makeChannelEvent({ channel: 'app', threadId, senderId: account.id, isOwner: false }),
      );
      setTurnModel([
        { type: 'tool-call', toolName: 'wait', input: JSON.stringify({ seconds: 3 }) },
        { type: 'text', text: `Done, ${name}.` },
      ]);
      const run = await start(runConversation, [{ threadId }]);
      run.returnValue.catch(() => {});
      turns.push(run.runId);
      await db.execute(sql`insert into workflow.workflow_runs values (${run.runId})`);
      for (const part of PARTS)
        await db.execute(
          sql`insert into ${sql.raw(`workflow.workflow_${part}`)} values (${run.runId})`,
        );
    }
    await new Promise((r) => setTimeout(r, 1_000)); // both are in their wait

    const deps = { ...ctx, db };
    expect(await deleteAccount(deps, ids[0]!)).toBe(true);
    expect(await getRun(turns[0]!).status).toBe('cancelled');
    for (const table of ['runs', ...PARTS]) {
      const left = await db.execute(sql`select * from ${sql.raw(`workflow.workflow_${table}`)}`);
      expect(left.rows.map((r) => Object.values(r)[0])).toEqual([turns[1]]);
    }
    await getRun(turns[1]!).returnValue;
    await vi.waitFor(() => expect(ctx.gateway.texts()).toEqual(['Done, Bo.']));
    await finishErasures(deps, 0);
    const people = (await db.select().from(accounts)).map((a) => a.id);
    expect(people).not.toContain(ids[0]);
    expect(people).toContain(ids[1]);
    const threads = new Set((await db.select().from(messages)).map((m) => m.threadId));
    expect([...threads]).toEqual([appThreadId(ids[1]!)]);
  });
});
