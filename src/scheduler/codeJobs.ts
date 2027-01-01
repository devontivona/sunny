import { CronExpressionParser } from 'cron-parser';
import { and, eq, gte } from 'drizzle-orm';
import type { SunnyConfig } from '../config/index.js';
import type { Db } from '../db/client.js';
import { appMessages, messages, scheduleRuns } from '../db/schema.js';
import { logger } from '../logger.js';
import { spendReport } from '../spend/report.js';
import { stableUuid, type FileSchedule } from './index.js';

const log = logger('code-jobs');

/** Builtin schedules that are code, by the name in their `run:`. Each returns the message to send. */
export const CODE_JOBS: Record<string, (db: Db, config: SunnyConfig) => Promise<string>> = {
  spending: spendReport,
};

/** Later than this, a daily message is stale: skip it and wait for the next one. */
const LATE_MS = 2 * 60 * 60_000;
const MAX_TRIES = 3;

export interface CodeJobDeps {
  db: Db;
  config: SunnyConfig;
  send: (schedule: FileSchedule, text: string) => Promise<void>;
  jobs?: typeof CODE_JOBS;
}

/**
 * Runs those schedules, once per occurrence. The `schedule_runs` row is the record: its id comes
 * from the schedule and the time it was due, so a restart finds the same row and carries on from
 * it. The text is saved before it is sent, so a run interrupted around the send can tell whether
 * the message went out.
 */
export class CodeJobRunner {
  private readonly busy = new Set<string>();

  constructor(private readonly deps: CodeJobDeps) {}

  /** Called every tick; does nothing unless a run is due or unfinished. Never rejects. */
  async check(schedule: FileSchedule, now: Date): Promise<void> {
    if (this.busy.has(schedule.id)) return;
    this.busy.add(schedule.id);
    try {
      const due = CronExpressionParser.parse(schedule.spec, {
        currentDate: now,
        tz: schedule.timezone,
      })
        .prev()
        .toDate();
      if (now.getTime() - due.getTime() <= LATE_MS) await this.run(schedule, due);
    } catch (err) {
      // Left open, so the next tick tries again until it is too late to be worth sending.
      log.warn('code job did not finish; will retry', { name: schedule.label, err: String(err) });
    } finally {
      this.busy.delete(schedule.id);
    }
  }

  private async run(schedule: FileSchedule, due: Date): Promise<void> {
    const { db, send } = this.deps;
    const id = stableUuid(`run:${schedule.id}:${due.toISOString()}`);
    const save = (set: Partial<typeof scheduleRuns.$inferInsert>) =>
      db.update(scheduleRuns).set(set).where(eq(scheduleRuns.id, id));

    await db
      .insert(scheduleRuns)
      .values({ id, scheduleId: schedule.id, status: 'running' })
      .onConflictDoNothing();
    const [row] = await db.select().from(scheduleRuns).where(eq(scheduleRuns.id, id));
    if (!row || row.status !== 'running') return;

    let { output: text, error } = row;
    if (text === null) {
      const tries = row.restarts + 1;
      await save({ restarts: tries });
      try {
        const job = (this.deps.jobs ?? CODE_JOBS)[schedule.run ?? ''];
        if (!job) throw new Error(`there is no code job called '${schedule.run}'`);
        text = await job(db, this.deps.config);
      } catch (err) {
        if (tries < MAX_TRIES) throw err;
        log.error('code job failed', { name: schedule.label, err: String(err) });
        error = String(err);
        text = `I couldn't put together today's ${schedule.label} report. I'll try again tomorrow.`;
      }
      await save({ output: text, error });
    } else if (await this.wasSent(text, row.firedAt)) {
      return void (await save({ status: error ? 'failed' : 'completed' }));
    }
    await send(schedule, text);
    await save({ status: error ? 'failed' : 'completed' });
  }

  /** Whether an earlier try got as far as the chat. */
  private async wasSent(text: string, since: Date): Promise<boolean> {
    for (const sent of [messages, appMessages]) {
      const [found] = await this.deps.db
        .select({ text: sent.text })
        .from(sent)
        .where(and(eq(sent.text, text), eq(sent.role, 'assistant'), gte(sent.createdAt, since)))
        .limit(1);
      if (found) return true;
    }
    return false;
  }
}
