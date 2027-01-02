import { chmodSync, unlinkSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { connect } from 'node:net';
import { logger } from '../logger.js';
import { BoxesError, REQUESTS, type Method, type Params } from './api.js';
import type { Boxes } from './service.js';

const log = logger('boxes:api');

/** The door Sunny uses: `POST /<method>` with JSON, over a unix socket only this user can open. */

const MAX_REQUEST_BYTES = 50 * 1024 * 1024;

async function body(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    bytes += chunk.length;
    if (bytes > MAX_REQUEST_BYTES) throw new BoxesError('refused', 'That is too big to send.');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

async function answer(boxes: Boxes, req: IncomingMessage, res: ServerResponse): Promise<unknown> {
  const method = (req.url ?? '').slice(1) as Method;
  if (req.method !== 'POST' || !Object.hasOwn(REQUESTS, method)) {
    throw new BoxesError('refused', 'There is no such request.');
  }
  const gone = new AbortController();
  res.on('close', () => {
    if (!res.writableFinished) gone.abort();
  });
  const parsed = REQUESTS[method].safeParse(await body(req));
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new BoxesError('refused', `${issue?.path.join('.') ?? 'request'}: ${issue?.message}`);
  }
  return boxes.handle(method, parsed.data as Params<Method>, gone.signal);
}

const isLive = (path: string): Promise<boolean> =>
  new Promise((resolve) => {
    const socket = connect(path);
    socket.on('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.on('error', () => resolve(false));
  });

/** Opens the socket, replacing one left by a process that died. Refuses if another is running. */
export async function serveApi(boxes: Boxes, socketPath: string): Promise<Server> {
  if (await isLive(socketPath)) throw new Error(`already running: ${socketPath} answers`);
  try {
    unlinkSync(socketPath);
  } catch {
    // it wasn't there
  }
  const server = createServer((req, res) => {
    answer(boxes, req, res).then(
      (result) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ result }));
      },
      (err: unknown) => {
        const known = err instanceof BoxesError;
        if (!known) log.error('a request failed', { method: req.url, error: String(err) });
        if (res.destroyed) return;
        res.writeHead(known ? 400 : 500, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            error: known
              ? { code: err.code, message: err.message }
              : { code: 'unavailable', message: 'The sandbox had a problem. Try again.' },
          }),
        );
      },
    );
  });
  server.requestTimeout = 0;
  const umask = process.umask(0o177); // private from the moment it exists
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, resolve);
    });
  } finally {
    process.umask(umask);
  }
  chmodSync(socketPath, 0o600);
  return server;
}
