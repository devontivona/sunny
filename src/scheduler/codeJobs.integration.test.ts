import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestDb, type TestDb } from '../../tests/db.js';
import { makeConfig, OWNER_THREAD, tempRuntimeDir } from '../../tests/factories.js';
import { scheduleRuns } from '../db/schema.js';
import { ConversationStore } from '../gateway/store.js';
import { CODE_JOBS, CodeJobRunner, type CodeJobDeps } from './codeJobs.js';
import { FileScheduleRegistry, loadBuiltinSchedules } from './index.js';

const TZ = 'America/Denver';
/** Denver is UTC-7 in January. */
const at = (time: string, day = '10') => new Date(`2027-01-${day}T${time}:00-07:00`);

describe('code jobs', () => {
  let tdb: TestDb;
  let store: ConversationStore;
  let sent: string[];
  const spending = FileScheduleRegistry.load({
    runtimeDir: tempRuntimeDir(),
    threadId: OWNER_THREAD,
    timezone: TZ,
  })
    .list()
    .find((s) => s.label === 'spending')!;

  beforeEach(async () => {
    tdb = await createTestDb();
    store = new ConversationStore(tdb.db, 30);
    sent = [];
  });
  afterEach(() => tdb.teardown());

  /** A fresh runner, as after a restart. */
  const runner = (over: Partial<CodeJobDeps> = {}) =>
    new CodeJobRunner({
      db: tdb.db,
      config: makeConfig(),
      jobs: { spending: async () => 'the report' },
      send: async (schedule, text) => {
        sent.push(text);
        await store.appendOutbound(schedule.threadId, '', text);
      },
      ...over,
    });
  const runs = () => tdb.db.select().from(scheduleRuns);

  it('every builtin that names a code job names one that exists', () => {
    for (const def of loadBuiltinSchedules())
      if (def.run) expect(CODE_JOBS[def.run]).toBeTypeOf('function');
  });

  it('sends once a day at the hour, however often the process restarts', async () => {
    await runner().check(spending, at('08:29'));
    expect(sent).toEqual([]);
    const first = runner();
    await Promise.all([first.check(spending, at('08:31')), first.check(spending, at('08:31'))]);
    await runner().check(spending, at('08:32'));
    await runner().check(spending, at('10:00'));
    expect(sent).toEqual(['the report']);
    await runner().check(spending, at('08:31', '11'));
    expect(sent).toHaveLength(2);
    expect(await runs()).toMatchObject([{ status: 'completed' }, { status: 'completed' }]);
    // In the chat history, so the owner can ask about it.
    const history = await store.recentWindow(OWNER_THREAD);
    expect(history[0]).toMatchObject({ role: 'assistant', text: 'the report' });
  });

  it('catches up after a short outage but never sends a stale one', async () => {
    await runner().check(spending, at('10:31'));
    expect(sent).toEqual([]);
    expect(await runs()).toEqual([]);
    await runner().check(spending, at('09:40', '11'));
    expect(sent).toEqual(['the report']);
  });

  it('a run cut off around the send is finished, not repeated', async () => {
    const cutOff = (afterSend: boolean) =>
      runner({
        send: async (schedule, text) => {
          if (afterSend) await store.appendOutbound(schedule.threadId, '', text);
          throw new Error('process died');
        },
      });
    await cutOff(true).check(spending, at('08:31'));
    await runner().check(spending, at('08:40'));
    expect(sent).toEqual([]); // it had gone out

    await cutOff(false).check(spending, at('08:31', '11'));
    await runner().check(spending, at('08:40', '11'));
    await runner().check(spending, at('08:41', '11'));
    expect(sent).toEqual(['the report']); // yesterday's identical text doesn't count
    expect((await runs()).map((r) => r.status)).toEqual(['completed', 'completed']);
  });

  it('says so once when it cannot be written', async () => {
    const broken = runner({
      jobs: {
        spending: async () => {
          throw new Error('no such column');
        },
      },
    });
    for (const time of ['08:31', '08:32', '08:33', '08:34', '08:35']) {
      await broken.check(spending, at(time));
    }
    expect(sent).toEqual([
      "I couldn't put together today's spending report. I'll try again tomorrow.",
    ]);
    expect(await runs()).toMatchObject([{ status: 'failed', error: 'Error: no such column' }]);
  });
});
