import type {
  LanguageModelV4,
  LanguageModelV4CallOptions,
  LanguageModelV4StreamResult,
} from '@ai-sdk/provider';
import { createAnthropic } from '@ai-sdk/anthropic';
import { WORKFLOW_DESERIALIZE, WORKFLOW_SERIALIZE } from '@workflow/serde';

/**
 * Ramp Router transport for every Sunny model call.
 *
 * Router (https://docs.router.com) serves Anthropic's Messages API at
 * `https://api.router.com/v1/messages`, so we keep `@ai-sdk/anthropic` (adaptive thinking, effort,
 * cache control, reasoning signatures all pass through unchanged) and only swap the base URL + key.
 *
 * Spend attribution: Router reads a body-level `metadata` object (feature, environment, …). The
 * Anthropic provider only emits `metadata.user_id`, so a custom `fetch` merges our tags into the
 * JSON body. Router records the full object and forwards only `user_id` to Anthropic.
 *
 * WHY a class and not just `createAnthropic({ fetch })(id)`: durable turns journal the model
 * across the `doStreamStep` boundary via the WDK class-serialization protocol, and
 * `AnthropicLanguageModel`'s serializer drops non-JSON config (the `fetch`) — tags would silently
 * vanish on the host. This wrapper journals only `{ modelId, tags }` (plain data, and notably NO
 * API key — the bare provider journaled its resolved `x-api-key` header) and builds the real
 * provider lazily on the host, where `process.env` is available.
 */

export const ROUTER_BASE_URL = 'https://api.router.com/v1';
export const ROUTER_API_KEY_ENV = 'RAMP_ROUTER_API_KEY';

/** Spend-attribution tags. snake_case keys, short stable string values. */
export type RouterTags = Record<string, string>;

const TAG_KEY = /^[a-z][a-z0-9_]{0,63}$/;
const MAX_TAGS = 16;

/** Defaults on every call: which app and which environment the spend belongs to. */
export function defaultRouterTags(): RouterTags {
  return {
    app: 'sunny',
    environment: process.env.SUNNY_ENV || process.env.NODE_ENV || 'development',
  };
}

/** Merge defaults + call tags, validating shape (bad tags throw at construction, not mid-turn). */
export function routerMetadata(tags: RouterTags): RouterTags {
  const merged = { ...defaultRouterTags(), ...tags };
  const keys = Object.keys(merged);
  if (keys.length > MAX_TAGS) throw new Error(`Router metadata: at most ${MAX_TAGS} tags`);
  for (const k of keys) {
    if (!TAG_KEY.test(k)) throw new Error(`Router metadata: key "${k}" must be snake_case`);
    if (typeof merged[k] !== 'string' || merged[k].length === 0 || merged[k].length > 128) {
      throw new Error(`Router metadata: value for "${k}" must be a 1-128 char string`);
    }
  }
  if (merged.user !== undefined && !merged.user.includes('@')) {
    throw new Error('Router metadata: `user` must be an email address');
  }
  return merged;
}

/** A `fetch` that merges `metadata` into JSON request bodies (keeps the SDK's own `user_id`). */
export function taggingFetch(metadata: RouterTags, base: typeof fetch = fetch): typeof fetch {
  return async (input, init) => {
    if (init && typeof init.body === 'string') {
      try {
        const body = JSON.parse(init.body) as Record<string, unknown>;
        if (body && typeof body === 'object' && !Array.isArray(body)) {
          const existing = (body.metadata ?? {}) as Record<string, unknown>;
          body.metadata = { ...existing, ...metadata };
          init = { ...init, body: JSON.stringify(body) };
        }
      } catch {
        // Not JSON — send untouched.
      }
    }
    return base(input, init);
  };
}

/** Build the Router-backed Anthropic Messages model (host only — reads the key from env). */
export function createRouterAnthropicModel(modelId: string, tags: RouterTags): LanguageModelV4 {
  const apiKey = process.env[ROUTER_API_KEY_ENV];
  if (!apiKey) throw new Error(`${ROUTER_API_KEY_ENV} is not set — cannot call the model.`);
  return createAnthropic({
    baseURL: ROUTER_BASE_URL,
    apiKey,
    fetch: taggingFetch(routerMetadata(tags)),
  })(modelId) as LanguageModelV4;
}

// Same as @ai-sdk/anthropic's provider: remote images/PDFs are passed by URL.
const SUPPORTED_URLS: Record<string, RegExp[]> = {
  'image/*': [/^https?:\/\/.*$/],
  'application/pdf': [/^https?:\/\/.*$/],
};

/**
 * A serializable Router-backed Anthropic model. Construction is pure (safe in the workflow
 * sandbox); the provider is built on first use on the host.
 */
export class RouterLanguageModel implements LanguageModelV4 {
  readonly specificationVersion = 'v4' as const;
  /** Keep the stock provider name so `providerOptions.anthropic` keeps resolving. */
  readonly provider = 'anthropic.messages';
  readonly supportedUrls = SUPPORTED_URLS;
  private innerModel?: LanguageModelV4;

  constructor(
    public readonly modelId: string,
    public readonly tags: RouterTags,
  ) {}

  private get inner(): LanguageModelV4 {
    this.innerModel ??= createRouterAnthropicModel(this.modelId, this.tags);
    return this.innerModel;
  }

  doGenerate(options: LanguageModelV4CallOptions): ReturnType<LanguageModelV4['doGenerate']> {
    return this.inner.doGenerate(options);
  }

  async doStream(options: LanguageModelV4CallOptions): Promise<LanguageModelV4StreamResult> {
    return await this.inner.doStream(options);
  }

  static [WORKFLOW_SERIALIZE](model: RouterLanguageModel): { modelId: string; tags: RouterTags } {
    return { modelId: model.modelId, tags: model.tags };
  }

  static [WORKFLOW_DESERIALIZE](data: { modelId: string; tags: RouterTags }): RouterLanguageModel {
    return new RouterLanguageModel(data.modelId, data.tags);
  }
}

/** The Sunny model factory: `routerModel('claude-sonnet-5-5', { feature: 'agent-turn' })`. */
export function routerModel(modelId: string, tags: RouterTags): RouterLanguageModel {
  return new RouterLanguageModel(modelId, tags);
}
