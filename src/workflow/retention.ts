import { sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { logger } from '../logger.js';

const log = logger('workflow:retention');

const DAY_MS = 24 * 60 * 60_000;

/**
 * Terminal run statuses (public.status enum): a run in one of these is finished and safe
 * to prune. `pending`/`running` are ACTIVE and are NEVER pruned, no matter how old — an
 * old-but-still-running run keeps all of its rows.
 */
const TERMINAL_STATUSES = ['completed', 'failed', 'cancelled'] as const;

/**
 * The prune cutoff: rows whose run is older than this are eligible. Returns `null` when
 * retention is disabled (`retentionDays` of 0, negative, or non-finite), which the sweep
 * treats as "do nothing". Pure and clock-injectable so the window math is unit-testable.
 */
export function retentionCutoff(now: number, retentionDays: number): Date | null {
  if (!Number.isFinite(retentionDays) || retentionDays <= 0) return null;
  return new Date(now - retentionDays * DAY_MS);
}

/**
 * Prune old workflow history (workflow-retention).
 *
 * The Workflow DevKit tables — `workflow.workflow_runs` and its child rows in
 * `workflow_events` / `workflow_steps` / `workflow_stream_chunks` (plus transient
 * `workflow_hooks` / `workflow_waits`) — have NO built-in expiry and grow unbounded; the
 * large CBOR payload columns pushed the DB to ~22 GB of TOAST in a few months. This sweep
 * deletes every TERMINAL run older than the retention window and all of its children.
 *
 * Best-effort, mirroring the scratch/outbox boot sweeps: a failure is logged, never thrown,
 * so a prune problem can't crash boot or the daily tick. Returns the number of runs deleted.
 *
 * Note: this only DELETEs. Autovacuum reclaims the dead space for reuse, which bounds the
 * steady-state on-disk size — it does not shrink the files back to the OS. Returning space
 * to the OS needs a one-time `VACUUM FULL` (done manually during the initial cleanup).
 *
 * @param retentionDays runs older than this are pruned; `0` (or negative) disables the sweep.
 * @param now injectable clock (ms since epoch) for testing.
 */
export async function pruneWorkflowHistory(
  db: Db,
  retentionDays: number,
  now: number = Date.now(),
): Promise<number> {
  const cutoff = retentionCutoff(now, retentionDays);
  if (!cutoff) return 0; // disabled
  const statuses = sql.join(
    TERMINAL_STATUSES.map((s) => sql`${s}`),
    sql`, `,
  );
  try {
    // One data-modifying CTE: `doomed` is evaluated once and every child DELETE plus the
    // final run DELETE read that same snapshot, so the prune is atomic and cannot orphan a
    // child (these WDK tables have no FK cascades). Children are keyed by run_id (indexed);
    // runs by their primary key. `rowCount` on the trailing statement is the runs deleted.
    const result = await db.execute(sql`
      WITH doomed AS (
        SELECT id FROM workflow.workflow_runs
        WHERE created_at < ${cutoff}
          AND status::text IN (${statuses})
      ),
      del_chunks AS (DELETE FROM workflow.workflow_stream_chunks WHERE run_id IN (SELECT id FROM doomed)),
      del_events AS (DELETE FROM workflow.workflow_events        WHERE run_id IN (SELECT id FROM doomed)),
      del_steps  AS (DELETE FROM workflow.workflow_steps         WHERE run_id IN (SELECT id FROM doomed)),
      del_hooks  AS (DELETE FROM workflow.workflow_hooks         WHERE run_id IN (SELECT id FROM doomed)),
      del_waits  AS (DELETE FROM workflow.workflow_waits         WHERE run_id IN (SELECT id FROM doomed))
      DELETE FROM workflow.workflow_runs WHERE id IN (SELECT id FROM doomed)
    `);
    const runsDeleted = result.rowCount ?? 0;
    if (runsDeleted > 0) {
      log.info('workflow retention prune', {
        runsDeleted,
        retentionDays,
        cutoff: cutoff.toISOString(),
      });
    }
    return runsDeleted;
  } catch (err) {
    log.warn('workflow retention prune failed (non-fatal)', { err: String(err) });
    return 0;
  }
}
