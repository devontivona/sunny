import { describe, expect, it, vi } from 'vitest';
import type { Db } from '../db/client.js';
import { pruneWorkflowHistory, retentionCutoff } from './retention.js';

const DAY_MS = 24 * 60 * 60_000;

/** Minimal fake Db: records the single `execute` call and returns a canned rowCount. */
function fakeDb(rowCount: number): { db: Db; execute: ReturnType<typeof vi.fn> } {
  const execute = vi.fn().mockResolvedValue({ rowCount });
  return { db: { execute } as unknown as Db, execute };
}

describe('pruneWorkflowHistory (workflow-retention)', () => {
  it('returns the runs-deleted count from the delete', async () => {
    const { db, execute } = fakeDb(42);
    const deleted = await pruneWorkflowHistory(db, 30, Date.now());
    expect(deleted).toBe(42);
    expect(execute).toHaveBeenCalledOnce();
  });

  it('is a no-op (no query issued) when retention is disabled with 0', async () => {
    const { db, execute } = fakeDb(0);
    const deleted = await pruneWorkflowHistory(db, 0, Date.now());
    expect(deleted).toBe(0);
    expect(execute).not.toHaveBeenCalled();
  });

  it('is a no-op for negative or non-finite retention', async () => {
    const { db, execute } = fakeDb(0);
    expect(await pruneWorkflowHistory(db, -5, Date.now())).toBe(0);
    expect(await pruneWorkflowHistory(db, Number.NaN, Date.now())).toBe(0);
    expect(execute).not.toHaveBeenCalled();
  });

  it('retentionCutoff is now minus retentionDays', () => {
    const now = Date.parse('2026-09-03T00:00:00Z');
    expect(retentionCutoff(now, 30)?.getTime()).toBe(now - 30 * DAY_MS);
    expect(retentionCutoff(now, 1)?.getTime()).toBe(now - DAY_MS);
  });

  it('retentionCutoff returns null when disabled (0, negative, non-finite)', () => {
    const now = Date.now();
    expect(retentionCutoff(now, 0)).toBeNull();
    expect(retentionCutoff(now, -5)).toBeNull();
    expect(retentionCutoff(now, Number.NaN)).toBeNull();
  });

  it('never throws — a query failure is swallowed and reported as 0 deleted', async () => {
    const execute = vi.fn().mockRejectedValue(new Error('connection reset'));
    const db = { execute } as unknown as Db;
    await expect(pruneWorkflowHistory(db, 30, Date.now())).resolves.toBe(0);
  });
});
