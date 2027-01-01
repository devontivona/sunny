import { sql, type SQL } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { logger } from '../logger.js';

const log = logger('workflow:history');

/** What a run was started with: its first argument. */
export type RunInput = Record<string, unknown>;

export interface WorkflowHistory {
  /**
   * Stop every run started with such an input, then delete what was recorded of it. Resolves to how
   * many are still in the middle of a step. Those write once more when it ends, so call this again
   * until it is 0.
   */
  erase(matches: (input: RunInput) => boolean): Promise<number>;
}

/** The workflow engine's own record: each step's arguments and results, so whole conversations. */
export function workflowHistory(db: Db): WorkflowHistory {
  return {
    async erase(matches) {
      const { getWorld } = await import('workflow/runtime');
      const { getRun } = await import('workflow/api');
      const { hydrateResourceIO, observabilityRevivers } = await import('workflow/observability');
      const matching = (holder: { input?: unknown }) => {
        const { input } = hydrateResourceIO(holder, observabilityRevivers) as { input?: unknown };
        const first: unknown = Array.isArray(input) ? input[0] : null;
        return !!first && typeof first === 'object' && matches(first as RunInput);
      };
      const world = await getWorld();
      const found = new Set<string>();
      let cursor: string | undefined;
      do {
        const page = await world.runs.list({
          pagination: { limit: 500, ...(cursor ? { cursor } : {}) },
          resolveData: 'all',
        });
        for (const run of page.data) {
          if (!matching(run)) continue;
          if (run.status === 'pending' || run.status === 'running')
            await getRun(run.runId)
              .cancel()
              .catch((err) =>
                log.warn('could not stop a run', { run: run.runId, err: String(err) }),
              );
          found.add(run.runId);
        }
        cursor = page.hasMore ? (page.cursor ?? undefined) : undefined;
      } while (cursor);
      // A queued start carries the input too, and the engine creates a missing run from it.
      for (const { runId, input } of await queuedStarts(db))
        if (matching({ input })) found.add(runId);
      return deleteRuns(db, [...found]);
    },
  };
}

/** A queued job's message is JSON in base64, and binary values in it are base64 again. */
const MESSAGE = sql.raw(`convert_from(decode(payload->>'data', 'base64'), 'utf8')`);

async function queuedStarts(db: Db): Promise<{ runId: string; input: unknown }[]> {
  const { rows } = await db.execute(sql`
    SELECT ${MESSAGE} AS message FROM graphile_worker._private_jobs
    WHERE position('"runInput"' in ${MESSAGE}) > 0
  `);
  return (rows as { message: string }[]).map(({ message }) => {
    const { runId, runInput } = JSON.parse(message, (_key, v: unknown) => {
      const bytes = v as { __type?: string; data?: string } | null;
      return bytes?.__type === 'Uint8Array'
        ? new Uint8Array(Buffer.from(bytes.data!, 'base64'))
        : v;
    }) as { runId: string; runInput: { input?: unknown } | null };
    return { runId, input: runInput?.input };
  });
}

/**
 * Delete these runs, and their jobs in the queue. Of one that is in the middle of a step, what the
 * engine needs to end it stays: without that the step fails, is tried again, and what it writes
 * belongs to no run. Returns how many of those there are.
 */
export async function deleteRuns(db: Db, runIds: string[]): Promise<number> {
  const list = (ids: string[]) =>
    sql`(${sql.join(
      ids.map((id) => sql`${id}`),
      sql`, `,
    )})`;
  // A workflow's job calls it one thing, a step's the other.
  const ofRun = sql`coalesce(${MESSAGE}::json->>'runId', ${MESSAGE}::json->>'workflowRunId')`;
  // A job locked before this process started was held by one that is gone.
  const held = sql`(locked_at IS NOT NULL AND locked_at > now() - make_interval(secs => ${process.uptime()}))`;
  let busyRuns = 0;
  for (let i = 0; i < runIds.length; i += 500) {
    const ids = runIds.slice(i, i + 500);
    busyRuns += await db.transaction(async (tx) => {
      // The queue first: after this, only a job that is already running can touch these runs.
      await tx.execute(sql`
        DELETE FROM graphile_worker._private_jobs WHERE ${ofRun} IN ${list(ids)} AND NOT ${held}
      `);
      const { rows } = await tx.execute(sql`
        SELECT DISTINCT ${ofRun} AS id FROM graphile_worker._private_jobs
        WHERE ${ofRun} IN ${list(ids)}
      `);
      const busy = (rows as { id: string }[]).map((r) => r.id);
      const children: [table: string, keep?: SQL][] = [
        ['workflow_stream_chunks'],
        ['workflow_events'],
        ['workflow_hooks'],
        ['workflow_waits'],
        ['workflow_steps', sql`status::text = 'running'`],
      ];
      // These tables have no cascades.
      for (const [table, keep] of children)
        await tx.execute(sql`
          DELETE FROM workflow.${sql.identifier(table)} WHERE run_id IN ${list(ids)}
          ${keep && busy.length ? sql`AND NOT (${keep} AND run_id IN ${list(busy)})` : sql``}
        `);
      await tx.execute(sql`
        DELETE FROM workflow.workflow_runs WHERE id IN ${list(ids)}
        ${busy.length ? sql`AND id NOT IN ${list(busy)}` : sql``}
      `);
      return busy.length;
    });
  }
  return busyRuns;
}
