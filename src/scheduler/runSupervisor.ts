import { and, desc, eq, isNull, lt, ne } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { scheduleRuns, type ScheduleRunRow } from '../db/schema.js';
import type { ScheduledJobInput } from '../../workflows/scheduledJob.js';
import type { Audience } from '../agent/audience.js';
import {
  JOB_RESTART_DELAYS_MS,
  MAX_JOB_RESTARTS,
  SUBAGENT_MAX_RUNTIME_MS,
} from '../agent/limits.js';
import { continuationBrief } from '../agent/runTrail.js';
import { logger } from '../logger.js';

const log = logger('scheduled-runs');

export interface ScheduledRunDeps {
  db: Db;
  start: (input: ScheduledJobInput) => Promise<{ runId: string; returnValue: Promise<unknown> }>;
  /** Re-attach to a run that is already going. */
  attach: (runId: string) => Promise<unknown>;
  cancelRun: (runId: string) => Promise<void>;
  readTrail: (runId: string) => Promise<string>;
  /** Tell the schedule's audience that it did not finish. */
  report: (audience: Audience, input: ScheduledJobInput, text: string) => Promise<void>;
  restartDelaysMs?: readonly number[];
}

/**
 * Starts and looks after fired schedules, the counterpart of `DelegationSupervisor` for children.
 * The workflow records its own success; anything else has to be noticed from outside.
 */
export class ScheduledRunSupervisor {
  private readonly recovering = new Set<string>();

  constructor(private readonly deps: ScheduledRunDeps) {}

  /** Start the run for a `schedule_runs` row and watch it. */
  async dispatch(input: ScheduledJobInput): Promise<void> {
    const run = await this.deps.start(input);
    await this.save(input.runId, { wdkRunId: run.runId, input });
    this.watch(input.runId, run.runId, run.returnValue);
  }

  /** After a process restart: watch the runs still going, and close rows nobody can find. */
  async reattach(now = Date.now()): Promise<void> {
    const { db } = this.deps;
    await db
      .update(scheduleRuns)
      .set({ status: 'failed', error: 'lost track of this run' })
      .where(
        and(
          eq(scheduleRuns.status, 'running'),
          isNull(scheduleRuns.wdkRunId),
          lt(scheduleRuns.firedAt, new Date(now - SUBAGENT_MAX_RUNTIME_MS)),
        ),
      );
    for (const row of await this.running()) {
      if (row.wdkRunId) this.watch(row.id, row.wdkRunId, this.deps.attach(row.wdkRunId));
      else if (row.input) void this.recover(row.id, undefined, 'the process restarted');
    }
  }

  running(): Promise<ScheduleRunRow[]> {
    return this.deps.db.select().from(scheduleRuns).where(eq(scheduleRuns.status, 'running'));
  }

  /** The run ended without the row being closed, and it did succeed. */
  async markCompleted(rowId: string): Promise<void> {
    await this.save(rowId, { status: 'completed' });
  }

  private watch(rowId: string, wdkRunId: string, returnValue: Promise<unknown>): void {
    returnValue.then(undefined, (err: unknown) => {
      log.error('scheduled run failed', { runId: rowId, wdkRunId, err: String(err) });
      return this.recover(rowId, wdkRunId, String(err));
    });
  }

  /** Start a dead or hung run again, or record the failure and say so. */
  async recover(
    rowId: string,
    wdkRunId: string | undefined,
    reason: string,
    opts: { hung?: boolean; giveUp?: boolean } = {},
  ): Promise<void> {
    if (this.recovering.has(rowId)) return;
    this.recovering.add(rowId);
    try {
      const row = await this.row(rowId);
      if (!row || row.status !== 'running') return;
      // A restart already replaced this run, so news of its end is old news.
      if (wdkRunId && row.wdkRunId && row.wdkRunId !== wdkRunId) return;
      if (opts.hung && wdkRunId) {
        const cancelled = await this.deps.cancelRun(wdkRunId).then(
          () => true,
          (err: unknown) => {
            log.error('could not cancel a hung scheduled run', { wdkRunId, err: String(err) });
            return false;
          },
        );
        // Two live runs of one job is worse than none.
        if (!cancelled) return void (await this.fail(row, reason));
      }
      if (opts.giveUp || !(await this.tryRestart(row, wdkRunId, reason))) {
        await this.fail(row, reason);
      }
    } catch (err) {
      log.error('scheduled run recovery failed', { runId: rowId, err: String(err) });
    } finally {
      this.recovering.delete(rowId);
    }
  }

  private async tryRestart(
    row: ScheduleRunRow,
    wdkRunId: string | undefined,
    reason: string,
  ): Promise<boolean> {
    if (!row.input || row.restarts >= MAX_JOB_RESTARTS) return false;
    try {
      const input = row.input as ScheduledJobInput;
      const trail = wdkRunId ? await this.deps.readTrail(wdkRunId).catch(() => '') : '';
      const delays = this.deps.restartDelaysMs ?? JOB_RESTART_DELAYS_MS;
      await new Promise((r) => setTimeout(r, delays[row.restarts] ?? 0));
      await this.save(row.id, { restarts: row.restarts + 1, wdkRunId: null });
      const run = await this.deps.start({
        ...input,
        prompt: continuationBrief(input.prompt, reason, trail),
      });
      await this.save(row.id, { wdkRunId: run.runId });
      log.warn('scheduled run restarted', { runId: row.id, from: wdkRunId, to: run.runId, reason });
      this.watch(row.id, run.runId, run.returnValue);
      return true;
    } catch (err) {
      log.error('scheduled run restart failed', { runId: row.id, err: String(err) });
      return false;
    }
  }

  private async fail(row: ScheduleRunRow, reason: string): Promise<void> {
    await this.save(row.id, { status: 'failed', error: reason });
    const input = row.input as ScheduledJobInput | null;
    if (!input) return;
    // A schedule that is broken every hour is reported once, not every hour.
    const [previous] = await this.deps.db
      .select({ status: scheduleRuns.status })
      .from(scheduleRuns)
      .where(and(eq(scheduleRuns.scheduleId, row.scheduleId), ne(scheduleRuns.id, row.id)))
      .orderBy(desc(scheduleRuns.firedAt))
      .limit(1);
    if (previous?.status === 'failed') return;
    await this.deps
      .report(
        input.audience,
        input,
        `[this scheduled job did not finish, and restarting it did not help: ` +
          `${reason.slice(0, 300)}. What it was meant to do: ${input.prompt.slice(0, 500)}]`,
      )
      .catch((err) => log.warn('could not report a failed scheduled run', { err: String(err) }));
  }

  private async row(id: string): Promise<ScheduleRunRow | undefined> {
    const [row] = await this.deps.db.select().from(scheduleRuns).where(eq(scheduleRuns.id, id));
    return row;
  }

  /** Only a row still running is updated, so a late event can't reopen a finished one. */
  private async save(id: string, set: Partial<typeof scheduleRuns.$inferInsert>): Promise<void> {
    await this.deps.db
      .update(scheduleRuns)
      .set(set)
      .where(and(eq(scheduleRuns.id, id), eq(scheduleRuns.status, 'running')));
  }
}
