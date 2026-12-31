import { afterEach, describe, expect, it } from 'vitest';
import { start } from 'workflow/api';
import { getWorld } from 'workflow/runtime';
import { runConversation } from '../../workflows/conversation.js';
import { listTurnsInFlight } from '../../src/agent/turnsInFlight.js';
import { makeChannelEvent } from '../factories.js';
import {
  setTurnModel,
  setupTestRuntime,
  teardownTestRuntime,
  type TestRuntimeCtx,
} from './harness.js';

/** Real runs, so a change to how the workflow library stores or names them fails here. */
describe('listTurnsInFlight', () => {
  let ctx: TestRuntimeCtx;
  afterEach(async () => {
    if (ctx) await teardownTestRuntime(ctx);
  });

  it('finds a running turn and its thread, and drops it once finished', async () => {
    ctx = await setupTestRuntime();
    const event = makeChannelEvent({ text: 'do something slow' });
    await ctx.store.appendInbound(event);
    setTurnModel([
      { type: 'tool-call', toolName: 'bash', input: JSON.stringify({ command: 'sleep 2' }) },
      { type: 'text', text: 'done' },
    ]);

    const run = await start(runConversation, [{ threadId: event.threadId }]);
    const mine = async () =>
      (await listTurnsInFlight(getWorld())).filter((t) => t.runId === run.runId);

    expect(await mine()).toEqual([{ runId: run.runId, threadId: event.threadId }]);
    await run.returnValue;
    expect(await mine()).toEqual([]);
  });
});
