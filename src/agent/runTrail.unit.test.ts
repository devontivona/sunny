import { describe, expect, it } from 'vitest';
import type { ModelCallStreamPart } from '@ai-sdk/workflow';
import { continuationBrief, renderTrail } from './runTrail.js';

const call = (command: string) =>
  ({ type: 'tool-call', toolCallId: 'c', toolName: 'bash', input: { command } }) as never;
const result = (output: string) =>
  ({ type: 'tool-result', toolCallId: 'c', toolName: 'bash', output }) as never;

describe('renderTrail', () => {
  it('lists actions with their results and ignores the rest', () => {
    const parts = [
      { type: 'text-delta', id: '1', text: 'hmm' } as ModelCallStreamPart,
      call('archive 1-500'),
      result('exit: 0'),
    ];
    expect(renderTrail(parts)).toBe('- bash: {"command":"archive 1-500"}\n  → exit: 0');
  });

  it('keeps the newest actions when there are too many', () => {
    const trail = renderTrail(
      Array.from({ length: 500 }, (_, i) => call(`step ${i} ${'x'.repeat(80)}`)),
    );
    expect(trail.length).toBeLessThan(17_000);
    expect(trail).toContain('step 499 ');
    expect(trail).not.toContain('"step 0 ');
    expect(trail).toMatch(/^\(\d+ earlier lines left out\)/);
  });
});

describe('continuationBrief', () => {
  it('keeps the task and warns against repeating work', () => {
    const brief = continuationBrief('Archive the mail.', 'it hung', '- bash: archive 1-500');
    expect(brief.startsWith('Archive the mail.')).toBe(true);
    expect(brief).toContain('it hung');
    expect(brief).toContain('archive 1-500');
    expect(brief).toContain('do not repeat anything already done');
  });
});
