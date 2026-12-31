import { describe, expect, it } from 'vitest';
import type { LanguageModelV4, LanguageModelV4StreamPart } from '@ai-sdk/provider';
import { ModelStalledError, streamWithStallGuard } from './modelStall.js';

type Part = LanguageModelV4StreamPart;
const delta = (d: string): Part => ({ type: 'text-delta', id: '1', delta: d });

/** A model whose stream is driven by the test. */
function model(feed: (c: ReadableStreamDefaultController<Part>) => void): LanguageModelV4 {
  return {
    doStream: async () => ({ stream: new ReadableStream<Part>({ start: feed }) }),
  } as unknown as LanguageModelV4;
}
const options = { prompt: [] };

async function read(stream: ReadableStream<Part>): Promise<number> {
  const reader = stream.getReader();
  let n = 0;
  while (!(await reader.read()).done) n++;
  return n;
}

describe('streamWithStallGuard', () => {
  it('fails a call that never starts, and aborts the request', async () => {
    let signal: AbortSignal | undefined;
    const silent = {
      doStream: (o: { abortSignal?: AbortSignal }) => {
        signal = o.abortSignal;
        return new Promise(() => {});
      },
    } as unknown as LanguageModelV4;
    await expect(streamWithStallGuard(silent, options, 20)).rejects.toThrow(ModelStalledError);
    expect(signal?.aborted).toBe(true);
  });

  it('fails a stream that goes silent partway', async () => {
    const { stream } = await streamWithStallGuard(
      model((c) => c.enqueue(delta('a'))),
      options,
      20,
    );
    await expect(read(stream)).rejects.toThrow(ModelStalledError);
  });

  it('never cuts off a stream that keeps moving, however long it takes', async () => {
    const slow = model((c) => {
      let n = 0;
      const t = setInterval(() => {
        c.enqueue(delta('a'));
        if (++n === 8) {
          clearInterval(t);
          c.close();
        }
      }, 25);
    });
    const { stream } = await streamWithStallGuard(slow, options, 120);
    expect(await read(stream)).toBe(8); // 200ms in total, past the 120ms limit
  });
});
