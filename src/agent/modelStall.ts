import type {
  LanguageModelV4,
  LanguageModelV4CallOptions,
  LanguageModelV4StreamPart,
  LanguageModelV4StreamResult,
} from '@ai-sdk/provider';

/** A model call went silent. Thrown inside the durable step, so the step retries by itself. */
export class ModelStalledError extends Error {
  constructor(stallMs: number) {
    super(`the model sent nothing for ${Math.round(stallMs / 1000)}s`);
    this.name = 'ModelStalledError';
  }
}

/**
 * `doStream`, failing if the provider goes silent for `stallMs`, before the first part or between
 * parts. A stream that keeps moving is never cut off, however long it runs.
 */
export async function streamWithStallGuard(
  model: LanguageModelV4,
  options: LanguageModelV4CallOptions,
  stallMs: number,
): Promise<LanguageModelV4StreamResult> {
  const abort = new AbortController();
  const signal = options.abortSignal
    ? AbortSignal.any([options.abortSignal, abort.signal])
    : abort.signal;

  const guard = async <T>(work: PromiseLike<T>): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stalled = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const err = new ModelStalledError(stallMs);
        reject(err);
        abort.abort(err);
      }, stallMs);
    });
    try {
      return await Promise.race([work, stalled]);
    } finally {
      clearTimeout(timer);
    }
  };

  const result = await guard(model.doStream({ ...options, abortSignal: signal }));
  const reader = result.stream.getReader();
  const stream = new ReadableStream<LanguageModelV4StreamPart>({
    async pull(controller) {
      try {
        const { done, value } = await guard(reader.read());
        if (done) controller.close();
        else controller.enqueue(value);
      } catch (err) {
        controller.error(err);
        void reader.cancel(err).catch(() => {});
      }
    },
    cancel: (reason) => reader.cancel(reason),
  });
  return { ...result, stream };
}
