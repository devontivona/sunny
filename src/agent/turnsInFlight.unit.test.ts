import { describe, expect, it } from 'vitest';
import { listTurnsInFlight } from './turnsInFlight.js';

const bytes = (s: string) => new TextEncoder().encode(s);
const run = (runId: string, minute: number, input: unknown, name = 'runConversation') => ({
  runId,
  workflowName: `workflow//./workflows/x//${name}`,
  createdAt: new Date(Date.UTC(2026, 0, 1, 0, minute)),
  input,
});
const worldWith = (byStatus: Record<string, unknown[]>) =>
  ({
    runs: { list: async (p: { status: string }) => ({ data: byStatus[p.status] ?? [] }) },
  }) as unknown as Parameters<typeof listTurnsInFlight>[0];

describe('listTurnsInFlight', () => {
  it('returns queued and running turns oldest first, and ignores other workflows', async () => {
    const world = worldWith({
      running: [
        run('late', 3, bytes('devl[[1],{"threadId":2},"thread-a"]')),
        run('job', 1, bytes('devl[[1],{"threadId":2},"thread-a"]'), 'runSubagent'),
      ],
      pending: [run('early', 2, bytes('devl[[1],{"threadId":2},"thread-b"]'))],
    });
    expect(await listTurnsInFlight(world)).toEqual([
      { runId: 'early', threadId: 'thread-b' },
      { runId: 'late', threadId: 'thread-a' },
    ]);
  });

  it('still reports a turn whose input cannot be read', async () => {
    const world = worldWith({
      running: [
        run('garbled', 1, bytes('????')),
        run('empty', 2, undefined),
        run('ok', 3, bytes('devl[[1],{"threadId":2},"thread-a"]')),
      ],
    });
    expect(await listTurnsInFlight(world)).toEqual([
      { runId: 'garbled', threadId: undefined },
      { runId: 'empty', threadId: undefined },
      { runId: 'ok', threadId: 'thread-a' },
    ]);
  });
});
