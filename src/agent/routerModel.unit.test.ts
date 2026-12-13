import { describe, expect, it } from 'vitest';
import { RouterLanguageModel, routerMetadata, taggingFetch } from './routerModel.js';

describe('taggingFetch', () => {
  it('merges Router tags into the JSON body and keeps the SDK metadata', async () => {
    let sent: unknown;
    const base = (async (_input: unknown, init?: RequestInit) => {
      sent = JSON.parse(String(init?.body));
      return new Response('{}');
    }) as unknown as typeof fetch;
    const f = taggingFetch({ feature: 'agent-turn', app: 'sunny' }, base);
    await f('https://api.router.com/v1/messages', {
      method: 'POST',
      body: JSON.stringify({ model: 'x', metadata: { user_id: 'u1' } }),
    });
    expect(sent).toEqual({
      model: 'x',
      metadata: { user_id: 'u1', feature: 'agent-turn', app: 'sunny' },
    });
  });

  it('passes non-JSON bodies through untouched', async () => {
    let sent: unknown;
    const base = (async (_i: unknown, init?: RequestInit) => {
      sent = init?.body;
      return new Response('');
    }) as unknown as typeof fetch;
    await taggingFetch({ feature: 'x' }, base)('https://e', { method: 'POST', body: 'not json' });
    expect(sent).toBe('not json');
  });
});

describe('routerMetadata', () => {
  it('rejects non-snake_case keys and non-email users', () => {
    expect(() => routerMetadata({ FeatureName: 'x' })).toThrow(/snake_case/);
    expect(() => routerMetadata({ user: 'devon' })).toThrow(/email/);
  });

  it('accepts valid tags and fills defaults', () => {
    const m = routerMetadata({ feature: 'agent-turn' });
    expect(m.feature).toBe('agent-turn');
    expect(m.app).toBe('sunny');
    expect(typeof m.environment).toBe('string');
  });
});

describe('RouterLanguageModel serialization', () => {
  it('journals only model id and tags, never a key or headers', () => {
    const model = new RouterLanguageModel('claude-sonnet-5-5', { feature: 'agent-turn' });
    // Look the symbol up by description: importing `@workflow/serde` here would make the
    // workflow builder treat this test file as a serde file and bundle vitest into the sandbox.
    const sym = Object.getOwnPropertySymbols(RouterLanguageModel).find(
      (s) => s.description === 'workflow' + '-serialize',
    );
    if (!sym) throw new Error('RouterLanguageModel is missing its serialize symbol');
    const ser = (RouterLanguageModel as unknown as Record<symbol, (m: unknown) => unknown>)[sym];
    if (!ser) throw new Error('serialize hook missing');
    const journaled = ser(model);
    expect(journaled).toEqual({ modelId: 'claude-sonnet-5-5', tags: { feature: 'agent-turn' } });
  });
});
