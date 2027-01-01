import { sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { logger } from '../logger.js';

const log = logger('workflow:history');

/** What a run was started with: its first argument. */
export type RunInput = Record<string, unknown>;

export interface WorkflowHistory {
  /** Stop every run started with such an input, then delete what was recorded of it. */
  erase(matches: (input: RunInput) => boolean): Promise<void>;
}

/** The workflow engine's own record: each step's arguments and results, so whole conversations. */
export function workflowHistory(db: Db): WorkflowHistory {
  return {
    async erase(matches) {
      const { getWorld } = await import('workflow/runtime');
      const { getRun } = await import('workflow/api');
      const { hydrateResourceIO, observabilityRevivers } = await import('workflow/observability');
      const world = await getWorld();
      const found: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await world.runs.list({
          pagination: { limit: 500, ...(cursor ? { cursor } : {}) },
          resolveData: 'all',
        });
        for (const run of page.data) {
          const { input } = hydrateResourceIO(run, observabilityRevivers) as { input?: unknown };
          const first: unknown = Array.isArray(input) ? input[0] : null;
          if (!first || typeof first !== 'object' || !matches(first as RunInput)) continue;
          if (run.status === 'pending' || run.status === 'running')
            await getRun(run.runId)
              .cancel()
              .catch((err) =>
                log.warn('could not stop a run', { run: run.runId, err: String(err) }),
              );
          found.push(run.runId);
        }
        cursor = page.hasMore ? (page.cursor ?? undefined) : undefined;
      } while (cursor);
      await deleteRuns(db, found);
    },
  };
}

/** These tables have no cascades. One statement, so a run is never left without its parts. */
export async function deleteRuns(db: Db, runIds: string[]): Promise<void> {
  for (let i = 0; i < runIds.length; i += 500) {
    const ids = sql`(${sql.join(
      runIds.slice(i, i + 500).map((id) => sql`${id}`),
      sql`, `,
    )})`;
    await db.execute(sql`
      WITH del_chunks AS (DELETE FROM workflow.workflow_stream_chunks WHERE run_id IN ${ids}),
           del_events AS (DELETE FROM workflow.workflow_events        WHERE run_id IN ${ids}),
           del_steps  AS (DELETE FROM workflow.workflow_steps         WHERE run_id IN ${ids}),
           del_hooks  AS (DELETE FROM workflow.workflow_hooks         WHERE run_id IN ${ids}),
           del_waits  AS (DELETE FROM workflow.workflow_waits         WHERE run_id IN ${ids})
      DELETE FROM workflow.workflow_runs WHERE id IN ${ids}
    `);
  }
}
