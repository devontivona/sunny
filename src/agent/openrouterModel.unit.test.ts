import { describe, expect, it } from 'vitest';
import { OpenRouterLanguageModel, openrouterMetadata, taggingFetch } from './openrouterModel.js';

const capture = () => {
  const seen: { url?: string; body?: Record<string, unknown> } = {};
  const base = (async (input: unknown, init?: RequestInit) => {
    seen.url = String(input);
    seen.body = JSON.parse(String(init?.body));
    return new Response('{}');
  }) as unknown as typeof fetch;
  return { seen, base };
};

describe('taggingFetch', () => {
  it('puts custom tags under trace and keeps the SDK metadata.user_id', async () => {
    const { seen, base } = capture();
    const f = taggingFetch({ feature: 'agent-turn', app: 'sunny' }, base);
    await f('https://openrouter.ai/api/v1/messages', {
      method: 'POST',
      body: JSON.stringify({ model: 'x', metadata: { user_id: 'u1' } }),
    });
    expect(seen.body).toEqual({
      model: 'x',
      metadata: { user_id: 'u1' },
      trace: { feature: 'agent-turn', app: 'sunny' },
      provider: { sort: 'latency' },
    });
  });

  it('routes by latency by default but keeps an explicit provider preference', async () => {
    const { seen, base } = capture();
    const f = taggingFetch({ feature: 'x' }, base);
    await f('https://openrouter.ai/api/v1/messages', {
      method: 'POST',
      body: JSON.stringify({ model: 'x', provider: { sort: 'price' } }),
    });
    expect(seen.body?.provider).toEqual({ sort: 'price' });
  });

  it('sends session_id at the top level, not in trace', async () => {
    const { seen, base } = capture();
    await taggingFetch({ feature: 'agent-turn', session_id: 'thread-1' }, base)(
      'https://openrouter.ai/api/v1/messages',
      { method: 'POST', body: JSON.stringify({ model: 'x' }) },
    );
    expect(seen.body?.session_id).toBe('thread-1');
    expect(seen.body?.trace).toEqual({ feature: 'agent-turn' });
  });

  it('keeps an existing trace object and passes non-JSON bodies through untouched', async () => {
    const { seen, base } = capture();
    await taggingFetch({ feature: 'x' }, base)('https://e', {
      method: 'POST',
      body: JSON.stringify({ trace: { trace_name: 'turn' } }),
    });
    expect(seen.body?.trace).toEqual({ trace_name: 'turn', feature: 'x' });

    let raw: unknown;
    const rawBase = (async (_i: unknown, init?: RequestInit) => {
      raw = init?.body;
      return new Response('');
    }) as unknown as typeof fetch;
    await taggingFetch({ feature: 'x' }, rawBase)('https://e', {
      method: 'POST',
      body: 'not json',
    });
    expect(raw).toBe('not json');
  });
});

describe('openrouterMetadata', () => {
  it('rejects non-snake_case keys and oversized values', () => {
    expect(() => openrouterMetadata({ FeatureName: 'x' })).toThrow(/snake_case/);
    expect(() => openrouterMetadata({ feature: 'x'.repeat(129) })).toThrow(/1-128/);
  });

  it('accepts a long session_id and fills defaults', () => {
    const m = openrouterMetadata({ feature: 'agent-turn', session_id: 'x'.repeat(200) });
    expect(m.feature).toBe('agent-turn');
    expect(m.app).toBe('sunny');
    expect(typeof m.environment).toBe('string');
  });
});

describe('OpenRouterLanguageModel serialization', () => {
  it('journals only model id and tags, never a key or headers', () => {
    const model = new OpenRouterLanguageModel('anthropic/claude-sonnet-5.5', {
      feature: 'agent-turn',
    });
    // Look the symbol up by description: importing `@workflow/serde` here would make the
    // workflow builder treat this test file as a serde file and bundle vitest into the sandbox.
    const sym = Object.getOwnPropertySymbols(OpenRouterLanguageModel).find(
      (s) => s.description === 'workflow' + '-serialize',
    );
    if (!sym) throw new Error('OpenRouterLanguageModel is missing its serialize symbol');
    const ser = (OpenRouterLanguageModel as unknown as Record<symbol, (m: unknown) => unknown>)[
      sym
    ];
    if (!ser) throw new Error('serialize hook missing');
    const journaled = ser(model);
    expect(journaled).toEqual({
      modelId: 'anthropic/claude-sonnet-5.5',
      tags: { feature: 'agent-turn' },
    });
  });
});
