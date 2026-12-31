import { sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import {
  HUNG_STEP_AFTER_MS,
  LONG_COMMAND_AFTER_MS,
  NUDGE_EVERY_MS,
  STRANDED_AFTER_MS,
  STRANDED_MID_STEP_AFTER_MS,
} from './limits.js';

/** What the workflow tables say about one background run right now. */
export interface RunHealth {
  status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled' | 'missing';
  /** Last time anything was recorded: a step starting or ending, or streamed model output. */
  lastActivityAt: number;
  /** The step that has started and not finished (the longest-running, if several). */
  activeStep?: { id: string; name: string; since: number };
  /** Whether the queue still holds a job that will move this run forward. */
  queued: boolean;
  steps: number;
}

export type RunAction =
  | { do: 'nothing' }
  /** The run ended but nobody noticed. */
  | { do: 'settle' }
  /** Alive on paper, but the queue has dropped it. */
  | { do: 'requeue' }
  /** Not coming back: replace it with a new run. */
  | { do: 'restart'; reason: string }
  /** One shell command has run for a very long time. */
  | { do: 'escalate'; stepId: string; minutes: number }
  /** Working, but for a long time. */
  | { do: 'nudge' };

const minutes = (ms: number): number => Math.round(ms / 60_000);
const isShell = (step: string): boolean => step === 'bashStep';

/** Decide what one run needs. Pure, so every rule is unit-tested. */
export function assessRun(
  h: RunHealth,
  ctx: {
    now: number;
    /** Start of the job, or its last time check. */
    lastNudgeAt: number;
    /** Set once a re-queue was tried, with the activity seen then. */
    requeuedAtActivity?: number;
  },
): RunAction {
  const idle = ctx.now - h.lastActivityAt;
  if (h.status !== 'running' && h.status !== 'pending') {
    return idle >= STRANDED_AFTER_MS ? { do: 'settle' } : { do: 'nothing' };
  }

  // A queue entry can also be left behind, still locked, by a process that died.
  const leftover = !h.activeStep && idle >= HUNG_STEP_AFTER_MS;
  if (!h.queued || leftover) {
    if (idle < (h.activeStep ? STRANDED_MID_STEP_AFTER_MS : STRANDED_AFTER_MS)) {
      return { do: 'nothing' };
    }
    // Re-queueing already failed to move it, so it will not move.
    if (ctx.requeuedAtActivity === h.lastActivityAt) {
      return { do: 'restart', reason: `it stopped making progress ${minutes(idle)} minutes ago` };
    }
    return { do: 'requeue' };
  }

  if (h.activeStep) {
    const running = ctx.now - h.activeStep.since;
    if (isShell(h.activeStep.name)) {
      // Never killed here: it has its own timeout, and stopping it halfway could leave a mess.
      if (running >= LONG_COMMAND_AFTER_MS) {
        return { do: 'escalate', stepId: h.activeStep.id, minutes: minutes(running) };
      }
    } else if (idle >= HUNG_STEP_AFTER_MS) {
      return {
        do: 'restart',
        reason: `one step (${h.activeStep.name}) hung for ${minutes(idle)} minutes`,
      };
    }
  }

  return ctx.now - ctx.lastNudgeAt >= NUDGE_EVERY_MS ? { do: 'nudge' } : { do: 'nothing' };
}

/** Read one run's health from the workflow and queue tables. */
export async function readRunHealth(db: Db, runId: string): Promise<RunHealth> {
  // These columns are `timestamp` without a zone, written in UTC.
  const ms = (col: string) => sql.raw(`extract(epoch from ${col} at time zone 'UTC') * 1000`);
  const res = await db.execute(sql`
    select
      r.status::text as status,
      ${ms('r.updated_at')} as run_at,
      (select ${ms('max(s.updated_at)')} from workflow.workflow_steps s where s.run_id = r.id) as step_at,
      (select ${ms('max(c.created_at)')} from workflow.workflow_stream_chunks c where c.run_id = r.id) as chunk_at,
      (select count(*)::int from workflow.workflow_steps s where s.run_id = r.id) as steps,
      exists (
        select 1 from graphile_worker._private_jobs j
        where j.attempts < j.max_attempts + (j.locked_at is not null)::int
          and position(r.id in convert_from(decode(j.payload->>'data', 'base64'), 'utf8')) > 0
      ) as queued,
      a.step_id, a.step_name, ${ms('a.updated_at')} as active_since
    from workflow.workflow_runs r
    left join lateral (
      select step_id, step_name, updated_at from workflow.workflow_steps s
      where s.run_id = r.id and s.status::text = 'running'
      order by updated_at asc limit 1
    ) a on true
    where r.id = ${runId}
  `);
  const row = (res as unknown as { rows: Record<string, unknown>[] }).rows[0];
  if (!row) return { status: 'missing', lastActivityAt: 0, queued: false, steps: 0 };
  return {
    status: row.status as RunHealth['status'],
    lastActivityAt: Math.max(Number(row.run_at), Number(row.step_at), Number(row.chunk_at)),
    ...(row.step_id
      ? {
          activeStep: {
            id: String(row.step_id),
            name: String(row.step_name).split('//').at(-1) ?? '',
            since: Number(row.active_since),
          },
        }
      : {}),
    queued: Boolean(row.queued),
    steps: Number(row.steps),
  };
}
