/** More than anything the app sends: a message is at most 20,000 characters. */
const MAX_BYTES = 256 * 1024;

export class BodyTooBigError extends Error {}

/**
 * A request's JSON, or null if it isn't any. Throws BodyTooBigError once it passes `maxBytes`, so
 * nobody can have the process hold, parse and store something huge.
 */
export async function readJson(req: Request, maxBytes = MAX_BYTES): Promise<unknown> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (req.body)
    for await (const chunk of req.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.byteLength;
      if (size > maxBytes) throw new BodyTooBigError(`over ${maxBytes} bytes`);
      chunks.push(chunk);
    }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return null;
  }
}
