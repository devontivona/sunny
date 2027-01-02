import { request } from 'node:http';
import { join } from 'node:path';
import { BoxesError, type Method, type Params, type Results } from './api.js';

export { BoxesError } from './api.js';
export type { BoxesErrorCode, BoxesStatus, PublishedApp } from './api.js';

/**
 * How Sunny asks for anything to do with friends' sandboxes. Every call either gives its result or
 * throws a `BoxesError` whose message is plain words, fit to hand to the model. It never falls back to
 * this machine.
 */
export type BoxesClient = {
  [M in Method]: (params: Params<M>, opts?: { signal?: AbortSignal }) => Promise<Results[M]>;
};

export const boxesDir = (runtimeDir: string): string => join(runtimeDir, 'boxes');
export const boxesSocket = (runtimeDir: string): string => join(boxesDir(runtimeDir), 'api.sock');

const OFF = 'Sandboxes are not running on this machine right now.';

function call<M extends Method>(
  socketPath: string,
  method: M,
  params: Params<M>,
  signal?: AbortSignal,
): Promise<Results[M]> {
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(JSON.stringify(params));
    let sent = false;
    const req = request(
      {
        socketPath,
        path: `/${method}`,
        method: 'POST',
        agent: false,
        signal,
        headers: { 'content-type': 'application/json', 'content-length': payload.length },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('error', lost);
        res.on('end', () => {
          try {
            const reply = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
              result: Results[M];
              error?: { code: BoxesError['code']; message: string };
            };
            if (reply.error) reject(new BoxesError(reply.error.code, reply.error.message));
            else resolve(reply.result);
          } catch (err) {
            lost(err as Error);
          }
        });
      },
    );
    const lost = (err: Error) => {
      if (signal?.aborted) return reject(err);
      reject(
        new BoxesError(
          'unavailable',
          sent ? 'The sandbox service stopped before this finished. It may be half done.' : OFF,
        ),
      );
    };
    req.on('socket', (socket) => socket.once('connect', () => (sent = true)));
    req.on('error', lost);
    req.end(payload);
  });
}

export function createBoxesClient(runtimeDir: string): BoxesClient {
  const socketPath = boxesSocket(runtimeDir);
  return new Proxy({} as BoxesClient, {
    get: (_, method) =>
      typeof method === 'string' && method !== 'then'
        ? (params: never, opts?: { signal?: AbortSignal }) =>
            call(socketPath, method as Method, params, opts?.signal)
        : undefined,
  });
}
