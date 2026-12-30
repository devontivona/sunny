import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_MAX_OUTPUT_TOKENS,
  OpenRouterLanguageModel,
  openrouterMetadata,
  taggingFetch,
} from './openrouterModel.js';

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

describe('OpenRouterLanguageModel output cap', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  /** Run one call through the REAL Anthropic provider and return the `max_tokens` it sent. */
  async function sentMaxTokens(
    modelId: string,
    method: 'doGenerate' | 'doStream',
    maxOutputTokens?: number,
  ): Promise<unknown> {
    let body: Record<string, unknown> | undefined;
    vi.stubEnv('OPENROUTER_API_KEY', 'test-key');
    // The tagging fetch captures the global at construction, so stub before building the model.
    vi.stubGlobal('fetch', async (_url: unknown, init?: RequestInit) => {
      body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response('{}', { status: 400 });
    });
    const model = new OpenRouterLanguageModel(modelId, { feature: 'agent-turn' });
    const prompt = [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'hi' }] }];
    await Promise.resolve(model[method]({ prompt, maxOutputTokens })).catch(() => undefined);
    return body?.max_tokens;
  }

  // The provider caps any model id it doesn't recognize at 4096 output tokens, thinking included.
  it.each(['deepseek/deepseek-v4.1-flash-1214', 'anthropic/claude-opus-5.5'])(
    'does not inherit the provider 4096 default for %s',
    async (modelId) => {
      expect(DEFAULT_MAX_OUTPUT_TOKENS).toBeGreaterThan(4096);
      expect(await sentMaxTokens(modelId, 'doStream')).toBe(DEFAULT_MAX_OUTPUT_TOKENS);
      expect(await sentMaxTokens(modelId, 'doGenerate')).toBe(DEFAULT_MAX_OUTPUT_TOKENS);
    },
  );

  it('keeps an explicit maxOutputTokens', async () => {
    expect(await sentMaxTokens('deepseek/deepseek-v4.1-flash-1214', 'doStream', 500)).toBe(500);
  });
});
