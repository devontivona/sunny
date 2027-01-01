/**
 * Records what each model call actually cost, at the one place every call passes through: the
 * `fetch` under `OpenRouterLanguageModel`.
 *
 * Workflow code bundles this file, so it is free of Node imports. The database half
 * (`ledger.ts`) registers itself as the sink on `globalThis`, which the server and the workflow
 * step bundle share. With no sink (tests, evals) responses pass through untouched.
 *
 * Nothing here may slow or fail a call: bytes are forwarded as they arrive, the sink is never
 * awaited, and every error on this side is swallowed. A lost record shows up in the report as
 * "unattributed".
 */

/** Whose work a call was part of. Plain data: it is journaled with the model. */
export interface SpendSource {
  kind: 'chat' | 'subagent' | 'scheduled';
  /** The conversation: the one being answered, or the one that started the work. */
  threadId?: string;
  /** A roster name, when a scheduled job is addressed to a person instead of a thread. */
  person?: string;
  /** The schedule, or the subagent's own inbox thread. */
  taskId?: string;
  /** What the schedule or subagent is called. */
  label?: string;
}

export interface SpendRecord {
  at: Date;
  /** OpenRouter's id for the call, for looking up a cost the response did not carry. */
  generationId: string | null;
  /** US dollars billed; null when the response ended without saying. */
  costUsd: number | null;
  model: string;
  feature: string;
  source: SpendSource | null;
}

const SINK = Symbol.for('sunny.spendSink');
type Sink = (record: SpendRecord) => void;

export function setSpendSink(sink: Sink | undefined): void {
  (globalThis as Record<symbol, unknown>)[SINK] = sink;
}

/** For runs journaled before they carried a source: the tags name the feature and the thread. */
export function sourceFromTags(tags: Record<string, string>): SpendSource | null {
  const session = tags.session_id;
  if (!session) return null;
  const scheduleId = /^schedule:(.+)$/.exec(session)?.[1];
  if (scheduleId) return { kind: 'scheduled', taskId: scheduleId };
  if (tags.feature === 'scheduled-job') return { kind: 'scheduled', threadId: session };
  return { kind: tags.feature === 'subagent-run' ? 'subagent' : 'chat', threadId: session };
}

/** The billed cost in one Messages API payload: a whole response, or one stream event. */
function costIn(json: string): number | null {
  try {
    const body = JSON.parse(json) as { usage?: { cost?: unknown } } | null;
    const cost = body?.usage?.cost;
    return typeof cost === 'number' && Number.isFinite(cost) ? cost : null;
  } catch {
    return null;
  }
}

/** A `fetch` that reports each successful response's cost to the sink. */
export function recordingFetch(
  call: Pick<SpendRecord, 'model' | 'feature' | 'source'>,
  base: typeof fetch,
): typeof fetch {
  return async (input, init) => {
    const response = await base(input, init);
    const sink = (globalThis as Record<symbol, unknown>)[SINK] as Sink | undefined;
    if (!sink || !response.ok || !response.body) return response;

    const streaming = response.headers.get('content-type')?.includes('text/event-stream') ?? false;
    const decoder = new TextDecoder();
    let pending = '';
    let costUsd: number | null = null;
    let settled = false;

    const readLines = (lines: string[]) => {
      for (const line of lines) {
        // Only the events that carry usage are worth parsing; text deltas are not.
        if (line.startsWith('data:') && line.includes('"cost"')) {
          costUsd = costIn(line.slice(5)) ?? costUsd;
        }
      }
    };
    const read = (chunk: Uint8Array) => {
      try {
        pending += decoder.decode(chunk, { stream: true });
        if (!streaming) return;
        const lines = pending.split('\n');
        pending = lines.pop() ?? '';
        readLines(lines);
      } catch {
        // Costs a record at worst.
      }
    };
    const settle = () => {
      if (settled) return;
      settled = true;
      try {
        if (streaming) readLines([pending]);
        else costUsd = costIn(pending);
        sink({
          ...call,
          at: new Date(),
          generationId: response.headers.get('x-generation-id'),
          costUsd,
        });
      } catch {
        // Same.
      }
    };

    const reader = response.body.getReader();
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) {
            settle();
            controller.close();
          } else {
            read(value);
            controller.enqueue(value);
          }
        } catch (err) {
          settle();
          controller.error(err);
        }
      },
      cancel(reason) {
        settle();
        return reader.cancel(reason);
      },
    });
    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };
}
