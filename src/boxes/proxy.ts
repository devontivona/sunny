import {
  createServer,
  request,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { Duplex } from 'node:stream';
import { logger } from '../logger.js';
import { BoxesError } from './api.js';

const log = logger('boxes:sites');

/** Serves friends' apps at `<name>.<domain>`: the tunnel sends every such host here. It answers for
 *  nothing else, and listens on loopback only. */

export interface Site {
  /** Wakes it if needed; the port on this machine that leads to it. */
  reach(): Promise<number>;
  /** Traffic keeps it awake. */
  touch(): void;
  /** It misbehaved; `reach` should look again. */
  doubt(): void;
  hitLimit(what: string): void;
}

export interface ProxyOptions {
  domain: string;
  find: (name: string) => Site | null;
  maxBodyBytes?: number;
  /** At once, per app, WebSockets included. */
  maxOpen?: number;
  maxPerMinute?: number;
  /** For an app to begin its answer. */
  answerMs?: number;
}

/** Meant for one hop only, so never passed on. */
const HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

/** Who the visitor is, as far as Cloudflare or another proxy says. Not the app's business. */
const isVisitorHeader = (name: string): boolean =>
  /^(cf-|x-forwarded-|x-envoy-)/.test(name) ||
  [
    'forwarded',
    'x-real-ip',
    'x-client-ip',
    'x-cluster-client-ip',
    'true-client-ip',
    'cdn-loop',
    'via',
  ].includes(name);

const named = (connection: string | undefined): string[] =>
  (connection ?? '').split(',').map((h) => h.trim().toLowerCase());

export function requestHeaders(headers: IncomingHttpHeaders): OutgoingHttpHeaders {
  const drop = named(headers.connection);
  const out: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (HOP.has(name) || drop.includes(name) || isVisitorHeader(name) || value === undefined)
      continue;
    out[name] = value;
  }
  out['x-forwarded-proto'] = 'https';
  return out;
}

/** An app shares its parent domain with Sunny's dashboard, so it may not set cookies for that, nor
 *  clear them (`Clear-Site-Data` reaches the whole registered domain). */
export function responseHeaders(headers: IncomingHttpHeaders): OutgoingHttpHeaders {
  const drop = named(headers.connection);
  const out: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (HOP.has(name) || drop.includes(name) || value === undefined) continue;
    if (name === 'clear-site-data') continue;
    if (name === 'set-cookie') {
      const own = (value as string[]).filter((c) => !/;\s*domain\s*(=|;|$)/i.test(c));
      if (own.length > 0) out[name] = own;
      continue;
    }
    out[name] = value;
  }
  return out;
}

/** The app's name, when the host is exactly one label under our domain. */
export function siteName(host: string | undefined, domain: string): string | null {
  const bare = (host ?? '').toLowerCase().replace(/:\d+$/, '');
  if (!bare.endsWith(`.${domain}`)) return null;
  const name = bare.slice(0, -domain.length - 1);
  return /^[a-z0-9-]+$/.test(name) ? name : null;
}

interface Use {
  open: number;
  minute: number;
  count: number;
}

export function createProxy(opts: ProxyOptions): Server {
  const maxBody = opts.maxBodyBytes ?? 25 * 1024 * 1024;
  const maxOpen = opts.maxOpen ?? 100;
  const maxPerMinute = opts.maxPerMinute ?? 1_200;
  const answerMs = opts.answerMs ?? 60_000;
  const uses = new Map<string, Use>();

  /** Counts one visit, or says why not. Call the returned function when it is over. */
  const enter = (name: string, site: Site): (() => void) | null => {
    const minute = Math.floor(Date.now() / 60_000);
    const use = uses.get(name) ?? { open: 0, minute, count: 0 };
    uses.set(name, use);
    if (use.minute !== minute) Object.assign(use, { minute, count: 0 });
    if (use.open >= maxOpen || use.count >= maxPerMinute) {
      // Once a minute is enough to say so.
      if (use.count !== Infinity) site.hitLimit('visitors at once or per minute');
      if (use.count >= maxPerMinute) use.count = Infinity;
      return null;
    }
    use.open++;
    use.count++;
    let over = false;
    return () => {
      if (over) return;
      over = true;
      use.open--;
      if (use.open === 0 && use.minute !== Math.floor(Date.now() / 60_000)) uses.delete(name);
    };
  };

  const plain = (res: ServerResponse, status: number, text: string, close = false) => {
    if (res.headersSent) return void res.destroy();
    res.writeHead(status, {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
      ...(status === 503 ? { 'retry-after': '10' } : {}),
      ...(close ? { connection: 'close' } : {}),
    });
    res.end(`${text}\n`);
  };

  const whyNot = (err: unknown): [number, string] =>
    err instanceof BoxesError && err.code === 'busy'
      ? [503, 'Busy right now. Try again in a moment.']
      : [502, "This app isn't working right now."];

  const serve = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const name = siteName(req.headers.host, opts.domain);
    const site = name && opts.find(name);
    if (!name || !site) return plain(res, 404, 'Not found');
    if (Number(req.headers['content-length'] ?? 0) > maxBody) {
      return plain(res, 413, 'Too large', true);
    }
    const leave = enter(name, site);
    if (!leave) return plain(res, 429, 'Too many visitors right now. Try again in a minute.');
    res.on('close', leave);

    const hasBody =
      req.headers['transfer-encoding'] !== undefined ||
      Number(req.headers['content-length'] ?? 0) > 0;
    const repeatable = !hasBody && (req.method === 'GET' || req.method === 'HEAD');

    const attempt = async (again: boolean): Promise<void> => {
      let port: number;
      try {
        port = await site.reach();
      } catch (err) {
        if (!(err instanceof BoxesError))
          log.warn('could not wake an app', { name, error: String(err) });
        return plain(res, ...whyNot(err), hasBody);
      }
      if (res.destroyed) return;
      const headers = requestHeaders(req.headers);
      if (req.headers['transfer-encoding']) headers['transfer-encoding'] = 'chunked';
      const upstream = request({
        host: '127.0.0.1',
        port,
        method: req.method,
        path: req.url,
        headers,
        agent: false,
        setHost: false,
      });
      const slow = setTimeout(() => {
        plain(res, 504, 'This app took too long to answer.', hasBody);
        upstream.destroy();
      }, answerMs);
      res.on('close', () => {
        clearTimeout(slow);
        upstream.destroy();
      });
      upstream.on('response', (answer) => {
        clearTimeout(slow);
        if (res.headersSent) return void answer.destroy();
        try {
          res.writeHead(answer.statusCode ?? 502, responseHeaders(answer.headers));
          res.flushHeaders();
        } catch {
          // An app can send a status or header that no server would. It must not take us down.
          answer.destroy();
          for (const header of res.getHeaderNames()) res.removeHeader(header);
          return plain(res, 502, "This app isn't working right now.", hasBody);
        }
        answer.on('data', () => site.touch());
        answer.on('error', () => res.destroy());
        answer.on('aborted', () => res.destroy());
        answer.pipe(res);
      });
      let failed = false;
      const fail = () => {
        clearTimeout(slow);
        if (failed) return;
        failed = true;
        if (res.headersSent || res.destroyed) return void res.destroy();
        site.doubt();
        if (again && repeatable) void attempt(false);
        else plain(res, 502, "This app isn't working right now.", hasBody);
      };
      upstream.on('error', fail);
      // Some nonsense (an upgrade nobody asked for) ends the connection without an error.
      upstream.on('close', () => {
        if (!res.headersSent) fail();
      });
      if (!hasBody) return void upstream.end();
      let bytes = 0;
      req.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        site.touch();
        if (bytes <= maxBody) return;
        plain(res, 413, 'Too large', true);
        req.unpipe(upstream);
        upstream.destroy();
      });
      req.on('error', () => upstream.destroy());
      req.pipe(upstream);
    };
    await attempt(true);
  };

  const server = createServer((req, res) => {
    serve(req, res).catch((err: unknown) => {
      log.error('a visit failed', { error: String(err) });
      plain(res, 502, "This app isn't working right now.", true);
    });
  });
  server.headersTimeout = 20_000;
  server.requestTimeout = 120_000;
  server.maxConnections = 1_000;

  const upgrade = async (req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> => {
    const refuse = (status: number, text: string) =>
      socket.end(`HTTP/1.1 ${status} ${text}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`);
    const name = siteName(req.headers.host, opts.domain);
    const site = name && opts.find(name);
    if (!name || !site) return void refuse(404, 'Not Found');
    if (req.headers.upgrade?.toLowerCase() !== 'websocket' || req.method !== 'GET') {
      return void refuse(400, 'Bad Request');
    }
    const leave = enter(name, site);
    if (!leave) return void refuse(429, 'Too Many Requests');
    socket.on('close', leave);
    let port: number;
    try {
      port = await site.reach();
    } catch (err) {
      return void refuse(whyNot(err)[0], 'Unavailable');
    }
    if (socket.destroyed) return;
    const upstream = request({
      host: '127.0.0.1',
      port,
      path: req.url,
      headers: { ...requestHeaders(req.headers), connection: 'Upgrade', upgrade: 'websocket' },
      agent: false,
      setHost: false,
      timeout: answerMs,
    });
    socket.on('close', () => upstream.destroy());
    upstream.on('timeout', () => upstream.destroy());
    upstream.on('error', () => {
      site.doubt();
      refuse(502, 'Bad Gateway');
    });
    upstream.on('response', (answer) => {
      answer.resume();
      refuse(answer.statusCode ?? 502, 'Refused');
    });
    upstream.on('upgrade', (answer, far, farHead) => {
      far.setTimeout(0);
      const lines = [
        'HTTP/1.1 101 Switching Protocols',
        'connection: Upgrade',
        'upgrade: websocket',
      ];
      for (const [key, value] of Object.entries(responseHeaders(answer.headers))) {
        for (const v of Array.isArray(value) ? value : [value]) lines.push(`${key}: ${String(v)}`);
      }
      socket.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (farHead.length > 0) socket.write(farHead);
      if (head.length > 0) far.write(head);
      socket.on('data', () => site.touch());
      far.on('data', () => site.touch());
      far.on('error', () => socket.destroy());
      far.on('close', () => socket.destroy());
      socket.on('close', () => far.destroy());
      far.pipe(socket);
      socket.pipe(far);
    });
    upstream.end();
  };
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    upgrade(req, socket, head).catch(() => socket.destroy());
  });
  return server;
}
