import { afterEach, describe, expect, it } from 'vitest';
import { recordingFetch, setSpendSink, sourceFromTags, type SpendRecord } from './record.js';

const call = {
  model: 'm',
  feature: 'agent-turn',
  source: { kind: 'chat' as const, threadId: 'app:dm:owner' },
};
const encoder = new TextEncoder();
const DELTA = 'data: {"type":"message_delta","usage":{"output_tokens":5,"cost":0.0123}}\n\n';

/** A response streamed in the given pieces, then closed, broken, or left hanging. */
function streamed(pieces: string[], then: 'close' | 'break' | 'hang' = 'close'): typeof fetch {
  return async () =>
    new Response(
      new ReadableStream({
        start(c) {
          for (const p of pieces) c.enqueue(encoder.encode(p));
          if (then === 'close') c.close();
        },
        pull(c) {
          if (then === 'break') c.error(new Error('connection lost'));
        },
      }),
      { headers: { 'content-type': 'text/event-stream', 'x-generation-id': 'gen-1' } },
    );
}

function collect(): SpendRecord[] {
  const records: SpendRecord[] = [];
  setSpendSink((r) => records.push(r));
  return records;
}

describe('recordingFetch', () => {
  afterEach(() => setSpendSink(undefined));

  it('reads the billed cost from a stream, even split mid-event, and passes every byte on', async () => {
    const records = collect();
    const body = `data: {"type":"message_start"}\n\n${DELTA}data: {"type":"message_stop"}\n\n`;
    const pieces = body.match(/[\s\S]{1,17}/g)!;
    const res = await recordingFetch(call, streamed(pieces))('https://x');
    expect(await res.text()).toBe(body);
    expect(records).toMatchObject([{ ...call, costUsd: 0.0123, generationId: 'gen-1' }]);
  });

  it('reads the cost from a whole JSON response', async () => {
    const records = collect();
    const base = async () => Response.json({ content: [], usage: { cost: 0.5 } });
    const res = await recordingFetch(call, base as typeof fetch)('https://x');
    expect(await res.json()).toMatchObject({ usage: { cost: 0.5 } });
    expect(records).toMatchObject([{ costUsd: 0.5, generationId: null }]);
  });

  it('is not fooled by the word "cost" in what the model wrote', async () => {
    const records = collect();
    const text =
      'data: {"type":"content_block_delta","delta":{"text":"{\\"cost\\": 99}"},"x":"cost"}\n\n';
    await (await recordingFetch(call, streamed([text, DELTA]))('https://x')).text();
    expect(records[0]?.costUsd).toBe(0.0123);
  });

  it('keeps the id of a call that broke or was abandoned, so it can be priced later', async () => {
    const records = collect();
    const broken = await recordingFetch(call, streamed(['data: {}\n\n'], 'break'))('https://x');
    await expect(broken.text()).rejects.toThrow('connection lost');
    const left = await recordingFetch(call, streamed(['data: {}\n\n'], 'hang'))('https://x');
    await left.body!.cancel();
    expect(records).toMatchObject([
      { costUsd: null, generationId: 'gen-1' },
      { costUsd: null, generationId: 'gen-1' },
    ]);
  });

  it('never fails the call when recording does, and ignores refused calls', async () => {
    setSpendSink(() => {
      throw new Error('database down');
    });
    const ok = await recordingFetch(call, streamed([DELTA]))('https://x');
    expect(await ok.text()).toBe(DELTA);

    const records = collect();
    const refused = async () => new Response('{"usage":{"cost":1}}', { status: 429 });
    await recordingFetch(call, refused as typeof fetch)('https://x');
    expect(records).toEqual([]);
  });
});

describe('sourceFromTags', () => {
  it('recovers what it can from a run journaled before sources existed', () => {
    const from = (feature: string, session_id?: string) =>
      sourceFromTags({ feature, ...(session_id ? { session_id } : {}) });
    expect(from('agent-turn', 't')).toEqual({ kind: 'chat', threadId: 't' });
    expect(from('subagent-run', 't')).toEqual({ kind: 'subagent', threadId: 't' });
    expect(from('scheduled-job', 't')).toEqual({ kind: 'scheduled', threadId: 't' });
    expect(from('scheduled-job', 'schedule:s1')).toEqual({ kind: 'scheduled', taskId: 's1' });
    expect(from('progress-translator')).toBeNull();
  });
});
