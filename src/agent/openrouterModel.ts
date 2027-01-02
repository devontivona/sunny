import type {
  LanguageModelV4,
  LanguageModelV4CallOptions,
  LanguageModelV4StreamResult,
} from '@ai-sdk/provider';
import { createAnthropic } from '@ai-sdk/anthropic';
import { WORKFLOW_DESERIALIZE, WORKFLOW_SERIALIZE } from '@workflow/serde';
import { recordingFetch, sourceFromTags, type SpendSource } from '../spend/record.js';

/**
 * OpenRouter transport for every Sunny model call.
 *
 * OpenRouter serves Anthropic's Messages API at `https://openrouter.ai/api/v1/messages`, so we keep
 * `@ai-sdk/anthropic` (adaptive thinking, effort, cache control and reasoning all pass through) and
 * only swap the base URL, the key and the model ID (e.g. `anthropic/claude-sonnet-5.6`, `deepseek/deepseek-v4.1-flash-1214`).
 *
 * Spend attribution: OpenRouter has no free-form `metadata` for tags. Custom keys go in the
 * request's `trace` object, which OpenRouter forwards to any Broadcast destination (e.g. Langfuse).
 * `session_id` is a top-level field: OpenRouter uses it to pin related requests to one provider,
 * which keeps the prompt cache warm. A custom `fetch` merges both into the JSON body, since the
 * Anthropic provider only emits `metadata.user_id`.
 *
 * WHY a class and not just `createAnthropic({ fetch })(id)`: durable turns journal the model
 * across the `doStreamStep` boundary via the WDK class-serialization protocol, and
 * `AnthropicLanguageModel`'s serializer drops non-JSON config (the `fetch`), so tags would silently
 * vanish on the host. This wrapper journals only `{ modelId, tags, spend }`, plain data and never
 * an API key (the bare provider journaled its resolved key header). It builds the real provider
 * lazily on the host, where `process.env` is available.
 */

export const OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';
export const OPENROUTER_API_KEY_ENV = 'OPENROUTER_API_KEY';
/** OpenRouter provider routing: pick the lowest-latency provider for each request. */
export const OPENROUTER_PROVIDER_PREFERENCES = { sort: 'latency' } as const;

/**
 * Output cap for calls that don't set their own. Without one, `@ai-sdk/anthropic` sends
 * `max_tokens: 4096` for every model id it doesn't recognize (all of ours, e.g. DeepSeek and
 * Opus 5.5), and thinking counts against it, so long answers were silently cut off. 64k is
 * accepted by 72 of the 73 OpenRouter endpoints serving our DeepSeek model (2026-12-30).
 */
export const DEFAULT_MAX_OUTPUT_TOKENS = 64_000;

/** Spend-attribution tags. snake_case keys, short stable string values. `session_id` is special. */
export type OpenRouterTags = Record<string, string>;

const TAG_KEY = /^[a-z][a-z0-9_]{0,63}$/;
const MAX_TAGS = 16;
const MAX_SESSION_ID = 256;

/** Defaults on every call: which app and which environment the spend belongs to. */
export function defaultOpenRouterTags(): OpenRouterTags {
  return {
    app: 'sunny',
    environment: process.env.SUNNY_ENV || process.env.NODE_ENV || 'development',
  };
}

/** Merge defaults + call tags, validating shape (bad tags throw at construction, not mid-turn). */
export function openrouterMetadata(tags: OpenRouterTags): OpenRouterTags {
  const merged = { ...defaultOpenRouterTags(), ...tags };
  const keys = Object.keys(merged);
  if (keys.length > MAX_TAGS) throw new Error(`OpenRouter tags: at most ${MAX_TAGS} tags`);
  for (const k of keys) {
    if (!TAG_KEY.test(k)) throw new Error(`OpenRouter tags: key "${k}" must be snake_case`);
    const max = k === 'session_id' ? MAX_SESSION_ID : 128;
    if (typeof merged[k] !== 'string' || merged[k].length === 0 || merged[k].length > max) {
      throw new Error(`OpenRouter tags: value for "${k}" must be a 1-${max} char string`);
    }
  }
  return merged;
}

/**
 * A `fetch` that writes our tags into the JSON body: custom keys under `trace` (forwarded to
 * Broadcast), `session_id` at the top level (provider stickiness). The SDK's own `metadata` is kept.
 */
export function taggingFetch(tags: OpenRouterTags, base: typeof fetch = fetch): typeof fetch {
  const { session_id: sessionId, ...trace } = tags;
  return async (input, init) => {
    if (init && typeof init.body === 'string') {
      try {
        const body = JSON.parse(init.body) as Record<string, unknown>;
        if (body && typeof body === 'object' && !Array.isArray(body)) {
          const existing = (body.trace ?? {}) as Record<string, unknown>;
          body.trace = { ...existing, ...trace };
          if (sessionId !== undefined) body.session_id = sessionId;
          // Route to the fastest provider by OpenRouter's rolling 5-min latency stats
          // (`sort: latency` turns off price load-balancing; fallbacks still apply).
          if (body.provider === undefined) body.provider = OPENROUTER_PROVIDER_PREFERENCES;
          init = { ...init, body: JSON.stringify(body) };
        }
      } catch {
        // Not JSON, so send untouched.
      }
    }
    return base(input, init);
  };
}

/** Build the OpenRouter-backed Anthropic Messages model (host only; reads the key from env). */
export function createOpenRouterAnthropicModel(
  modelId: string,
  tags: OpenRouterTags,
  spend?: SpendSource,
): LanguageModelV4 {
  const apiKey = process.env[OPENROUTER_API_KEY_ENV];
  if (!apiKey) throw new Error(`${OPENROUTER_API_KEY_ENV} is not set; cannot call the model.`);
  return createAnthropic({
    baseURL: OPENROUTER_BASE_URL,
    authToken: apiKey,
    fetch: taggingFetch(
      openrouterMetadata(tags),
      recordingFetch(
        {
          model: modelId,
          feature: tags.feature ?? 'unknown',
          source: spend ?? sourceFromTags(tags),
        },
        fetch,
      ),
    ),
  })(modelId) as LanguageModelV4;
}

function withOutputCap(options: LanguageModelV4CallOptions): LanguageModelV4CallOptions {
  return { ...options, maxOutputTokens: options.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS };
}

// Same as @ai-sdk/anthropic's provider: remote images/PDFs are passed by URL.
const SUPPORTED_URLS: Record<string, RegExp[]> = {
  'image/*': [/^https?:\/\/.*$/],
  'application/pdf': [/^https?:\/\/.*$/],
};

/**
 * A serializable OpenRouter-backed Anthropic model. Construction is pure (safe in the workflow
 * sandbox); the provider is built on first use on the host.
 */
export class OpenRouterLanguageModel implements LanguageModelV4 {
  readonly specificationVersion = 'v4' as const;
  /** Keep the stock provider name so `providerOptions.anthropic` keeps resolving. */
  readonly provider = 'anthropic.messages';
  readonly supportedUrls = SUPPORTED_URLS;
  private innerModel?: LanguageModelV4;

  constructor(
    public readonly modelId: string,
    public readonly tags: OpenRouterTags,
    /** Whose work this is, for our own spending record. Never sent to OpenRouter. */
    public readonly spend?: SpendSource,
  ) {}

  private get inner(): LanguageModelV4 {
    this.innerModel ??= createOpenRouterAnthropicModel(this.modelId, this.tags, this.spend);
    return this.innerModel;
  }

  doGenerate(options: LanguageModelV4CallOptions): ReturnType<LanguageModelV4['doGenerate']> {
    return this.inner.doGenerate(withOutputCap(options));
  }

  async doStream(options: LanguageModelV4CallOptions): Promise<LanguageModelV4StreamResult> {
    return await this.inner.doStream(withOutputCap(options));
  }

  static [WORKFLOW_SERIALIZE](model: OpenRouterLanguageModel): {
    modelId: string;
    tags: OpenRouterTags;
    spend?: SpendSource;
  } {
    return {
      modelId: model.modelId,
      tags: model.tags,
      ...(model.spend ? { spend: model.spend } : {}),
    };
  }

  static [WORKFLOW_DESERIALIZE](data: {
    modelId: string;
    tags: OpenRouterTags;
    spend?: SpendSource;
  }): OpenRouterLanguageModel {
    return new OpenRouterLanguageModel(data.modelId, data.tags, data.spend);
  }
}

/** The Sunny model factory: `openrouterModel('deepseek/deepseek-v4.1-flash-1214', { feature: 'agent-turn' })`. */
export function openrouterModel(
  modelId: string,
  tags: OpenRouterTags,
  spend?: SpendSource,
): OpenRouterLanguageModel {
  return new OpenRouterLanguageModel(modelId, tags, spend);
}
