import { hydrateResourceIO, observabilityRevivers } from 'workflow/observability';
import type { getWorld } from 'workflow/runtime';

export interface TurnInFlight {
  runId: string;
  /** Absent when the run's stored input could not be read. */
  threadId?: string;
}

/**
 * Conversation turns the last process left unfinished, oldest first. The workflow engine resumes
 * these by itself, so nothing else may start a turn for the same messages.
 *
 * Reads runs through the workflow library, which owns the stored format. Matching on the raw
 * column broke when that format changed, and every interrupted turn was then answered twice.
 */
export async function listTurnsInFlight(
  world: Pick<ReturnType<typeof getWorld>, 'runs'>,
): Promise<TurnInFlight[]> {
  const pages = await Promise.all(
    // `pending`: queued, but the process died before the first step.
    (['pending', 'running'] as const).map((status) =>
      world.runs.list({ status, pagination: { limit: 1000 }, resolveData: 'all' }),
    ),
  );
  return pages
    .flatMap((page) => page.data)
    .filter((run) => run.workflowName.endsWith('//runConversation'))
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
    .map((run) => ({ runId: run.runId, threadId: threadIdOf(run) }));
}

function threadIdOf(run: { input?: unknown }): string | undefined {
  // Leaves `input` as raw bytes when it can't be decoded.
  const { input } = hydrateResourceIO(run, observabilityRevivers);
  const threadId = Array.isArray(input)
    ? (input[0] as { threadId?: unknown } | undefined)?.threadId
    : undefined;
  return typeof threadId === 'string' ? threadId : undefined;
}
