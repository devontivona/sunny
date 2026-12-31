import { describe, expect, it } from 'vitest';
import { assessRun, type RunHealth } from './runHealth.js';

const MIN = 60_000;
const NOW = 1_000 * MIN;
const ago = (m: number) => NOW - m * MIN;

const health = (over: Partial<RunHealth> = {}): RunHealth => ({
  status: 'running',
  lastActivityAt: ago(0),
  queued: true,
  steps: 5,
  ...over,
});
const step = (name: string, m: number) => ({ id: 's1', name, since: ago(m) });
const assess = (h: RunHealth, over = {}) =>
  assessRun(h, { now: NOW, lastNudgeAt: ago(5), ...over });

describe('assessRun', () => {
  it('leaves a healthy run alone', () => {
    expect(assess(health())).toEqual({ do: 'nothing' });
    expect(assess(health({ activeStep: step('doStreamStep', 3), lastActivityAt: ago(3) }))).toEqual(
      {
        do: 'nothing',
      },
    );
  });

  it('re-queues a run the queue has dropped, once, then restarts it', () => {
    const dropped = health({ queued: false, lastActivityAt: ago(3) });
    expect(assess(dropped)).toEqual({ do: 'requeue' });
    expect(assess(dropped, { requeuedAtActivity: ago(3) })).toMatchObject({ do: 'restart' });
    // It moved after the last re-queue and was dropped again: re-queueing is worth another try.
    expect(assess(dropped, { requeuedAtActivity: ago(9) })).toEqual({ do: 'requeue' });
  });

  it('does not mistake the moment between two steps for a dropped run', () => {
    expect(assess(health({ queued: false, lastActivityAt: ago(1) }))).toEqual({ do: 'nothing' });
  });

  it('waits longer when a step may still be running, since re-queueing would run it twice', () => {
    const at = (m: number) =>
      assess(health({ queued: false, activeStep: step('bashStep', m), lastActivityAt: ago(m) }));
    expect(at(5)).toEqual({ do: 'nothing' });
    expect(at(11)).toEqual({ do: 'requeue' });
  });

  it('sees through a queue entry left behind by a dead process', () => {
    expect(assess(health({ lastActivityAt: ago(16) }))).toEqual({ do: 'requeue' });
  });

  it('restarts a hung step, but not one that is still streaming', () => {
    const activeStep = step('doStreamStep', 20);
    expect(assess(health({ activeStep, lastActivityAt: ago(20) }))).toMatchObject({
      do: 'restart',
    });
    expect(assess(health({ activeStep, lastActivityAt: ago(1) }))).toEqual({ do: 'nothing' });
  });

  it('never kills a long shell command; it asks someone to judge', () => {
    const at = (m: number) =>
      assess(health({ activeStep: step('bashStep', m), lastActivityAt: ago(m) }));
    expect(at(15)).toEqual({ do: 'nothing' });
    expect(at(90)).toEqual({ do: 'escalate', stepId: 's1', minutes: 90 });
  });

  it('sends a time check every 30 minutes', () => {
    expect(assess(health(), { lastNudgeAt: ago(29) })).toEqual({ do: 'nothing' });
    expect(assess(health(), { lastNudgeAt: ago(30) })).toEqual({ do: 'nudge' });
  });

  it('settles a run that ended unnoticed', () => {
    expect(assess(health({ status: 'failed', lastActivityAt: ago(1) }))).toEqual({ do: 'nothing' });
    expect(assess(health({ status: 'failed', lastActivityAt: ago(3) }))).toEqual({ do: 'settle' });
  });
});
