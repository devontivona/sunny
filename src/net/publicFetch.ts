import { lookup as dnsLookup } from 'node:dns/promises';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP, isIPv4 } from 'node:net';
import { networkInterfaces } from 'node:os';
import { pipeline, Readable, Transform } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';

/**
 * Fetch a URL somebody else chose, from a machine on a home network (friends-and-families).
 *
 * Any URL that comes from a member, a model or a web page goes through here, never through
 * `fetch`: this host can reach databases, Home Assistant and router pages that the person asking
 * cannot. Only public internet addresses are allowed. Each connection resolves the name ONCE,
 * checks every address, and connects to exactly those addresses, so a name that changes its
 * answer between check and use (DNS rebinding) gains nothing. Each redirect starts over.
 */

/** The URL is not something we will connect to. The message is safe to show the model. */
export class BlockedUrlError extends Error {
  override name = 'BlockedUrlError';
}

const IPV4_NOT_PUBLIC: Array<[string, number]> = [
  ['0.0.0.0', 8], // "this network"; 0.0.0.0 reaches loopback on Linux
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // CGNAT: Tailscale, and Alibaba's metadata service
  ['127.0.0.0', 8],
  ['168.63.129.16', 32], // Azure's host agent, on an otherwise public range
  ['169.254.0.0', 16], // link-local, including cloud metadata
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved and broadcast
];

/** Exceptions inside 2000::/3. Everything outside it (loopback, ULA, link-local, multicast,
 *  IPv4-mapped, NAT64) is refused by not being in it. */
const IPV6_NOT_PUBLIC: Array<[string, number]> = [
  ['2001::', 23], // IETF special purpose, including Teredo (embeds an IPv4 address)
  ['2001:db8::', 32],
  ['2002::', 16], // 6to4 (embeds an IPv4 address)
  ['3fff::', 20],
];

const notPublic = new BlockList();
for (const [net, prefix] of IPV4_NOT_PUBLIC) notPublic.addSubnet(net, prefix, 'ipv4');
for (const [net, prefix] of IPV6_NOT_PUBLIC) notPublic.addSubnet(net, prefix, 'ipv6');

const globalIpv6 = new BlockList();
globalIpv6.addSubnet('2000::', 3, 'ipv6');

/** The home network's own range can be publicly routable: with IPv6 every device usually has a
 *  global address, and from in here the router's firewall is not in the way. A home is typically
 *  handed a /56, so the whole of it counts as home, not just this machine's /64. */
function homeNetwork(interfaces: ReturnType<typeof networkInterfaces>): BlockList {
  const home = new BlockList();
  for (const { address, cidr, family } of Object.values(interfaces).flatMap((i) => i ?? [])) {
    const prefix = Number(cidr?.split('/')[1] ?? (family === 'IPv4' ? 32 : 128));
    if (family === 'IPv4') home.addSubnet(address, prefix, 'ipv4');
    else if (globalIpv6.check(address, 'ipv6')) {
      home.addSubnet(address, Math.min(prefix, 56), 'ipv6');
    }
  }
  return home;
}

/** True only for an IP address on the public internet and outside this machine's own network. */
export function isPublicAddress(ip: string, interfaces = networkInterfaces()): boolean {
  if (ip.includes('%')) return false; // a zone id only makes sense on a local link
  const version = isIP(ip);
  if (version === 0) return false;
  const family = version === 4 ? 'ipv4' : 'ipv6';
  if (family === 'ipv6' && !globalIpv6.check(ip, family)) return false;
  return !notPublic.check(ip, family) && !homeNetwork(interfaces).check(ip, family);
}

/** Parse a URL and apply the checks that need no network. `URL` itself turns odd spellings of an
 *  IPv4 address (decimal, hex, octal, short, full-width) into the plain one. */
export function parsePublicUrl(raw: string, base?: string): URL {
  let url: URL;
  try {
    url = new URL(raw, base);
  } catch {
    throw new BlockedUrlError('not a valid URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new BlockedUrlError('only http and https URLs are allowed');
  }
  if (url.username || url.password) {
    throw new BlockedUrlError('URLs with a username or password in them are not allowed');
  }
  return url;
}

export interface PublicFetchOptions {
  /** Most bytes to accept, counted after decompression. */
  maxBytes: number;
  /** Past `maxBytes`: fail (default), or keep what arrived and set `truncated`. */
  onOversize?: 'error' | 'truncate';
  /** For the whole fetch: names, redirects and body. Default 20s. */
  timeoutMs?: number;
  /** Default 5. */
  maxRedirects?: number;
  accept?: string;
}

export interface PublicResponse {
  /** Where the redirects ended. */
  url: string;
  status: number;
  /** The raw header, or ''. It is the server's claim, not a fact about the bytes. */
  contentType: string;
  body: Buffer;
  truncated: boolean;
}

export interface PublicFetchDeps {
  resolve: (hostname: string) => Promise<string[]>;
  isAllowed: (ip: string) => boolean;
}

const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/124.0.0.0 Safari/537.36';
const BROWSER = {
  'user-agent': USER_AGENT,
  'accept-language': 'en',
  'accept-encoding': 'gzip, deflate, br',
};
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/** `deps` exists for tests, which need a fake resolver and a server on loopback. Everything else
 *  uses `fetchPublic`. */
export function createPublicFetch(deps: PublicFetchDeps) {
  return async function fetchPublic(
    rawUrl: string,
    opts: PublicFetchOptions,
  ): Promise<PublicResponse> {
    const timeoutMs = opts.timeoutMs ?? 20_000;
    const maxRedirects = opts.maxRedirects ?? 5;
    const signal = AbortSignal.timeout(timeoutMs);
    try {
      let url = parsePublicUrl(rawUrl);
      for (let hop = 0; ; hop++) {
        const res = await connect(deps, url, await allowedAddresses(deps, url, signal), signal, {
          headers: { ...BROWSER, accept: opts.accept ?? '*/*' },
        });
        const status = res.statusCode ?? 0;
        const location = res.headers.location;
        if (REDIRECTS.has(status) && location) {
          res.destroy();
          if (hop >= maxRedirects) throw new Error(`more than ${maxRedirects} redirects`);
          url = parsePublicUrl(location, url.href);
          continue;
        }
        const { body, truncated } = await readBody(res, opts);
        return {
          url: url.href,
          status,
          contentType: res.headers['content-type'] ?? '',
          body,
          truncated,
        };
      }
    } catch (err) {
      if (signal.aborted) throw new Error(`timed out after ${timeoutMs / 1000}s`);
      throw err;
    }
  };
}

async function allowedAddresses(
  deps: PublicFetchDeps,
  url: URL,
  signal: AbortSignal,
): Promise<string[]> {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  // Node skips `lookup` for a literal address, so it must be checked here.
  const addresses = isIP(host) ? [host] : await abortable(deps.resolve(host), signal);
  if (addresses.length === 0) throw new Error('that site name has no address');
  // One private answer condemns the name: a public site has no reason to give one.
  if (!addresses.every(deps.isAllowed)) {
    throw new BlockedUrlError('that address is not on the public internet');
  }
  return addresses;
}

interface Outgoing {
  method?: string;
  headers: Record<string, string>;
  body?: Buffer;
  /** Give up when nothing arrives for this long. */
  idleMs?: number;
}

function connect(
  deps: PublicFetchDeps,
  url: URL,
  addresses: string[],
  signal: AbortSignal | undefined,
  { method = 'GET', headers, body, idleMs }: Outgoing,
): Promise<IncomingMessage> {
  const pinned = addresses.map((address) => ({ address, family: isIPv4(address) ? 4 : 6 }));
  const request = url.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const req = request(url, {
      agent: false, // no pooled sockets and no proxy from the environment
      signal,
      method,
      headers,
      lookup: (_host, options, done) => {
        if (options.all) done(null, pinned);
        else done(null, pinned[0]!.address, pinned[0]!.family);
      },
    });
    req.on('response', (res) => {
      // Already guaranteed by the pinning above. Kept so that a change to how we connect fails
      // closed.
      if (!deps.isAllowed(res.socket.remoteAddress ?? '')) {
        res.destroy();
        reject(new BlockedUrlError('that address is not on the public internet'));
      } else resolve(res);
    });
    req.on('error', reject);
    req.on('close', () => reject(new Error('the connection closed without an answer')));
    if (idleMs)
      req.setTimeout(idleMs, () => req.destroy(new Error(`nothing arrived for ${idleMs / 1000}s`)));
    req.end(body);
  });
}

/** How long a tool may work in silence, and the most one answer may hold. */
const IDLE_MS = 120_000;
const MAX_ANSWER_BYTES = 20_000_000;

/**
 * The same guard in the shape of `fetch`, for a client library that talks to a server a member chose:
 * any method, and an answer that streams. Redirects are followed for reads only, and a login is never
 * carried to another site.
 */
export function createPublicRequest(
  deps: PublicFetchDeps,
  { idleMs = IDLE_MS, maxBytes = MAX_ANSWER_BYTES } = {},
): typeof globalThis.fetch {
  return async (input, init) => {
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    let url = parsePublicUrl(input instanceof Request ? input.url : String(input));
    const request = new Request(input, init);
    const { method, redirect } = request;
    const body = request.body ? Buffer.from(await request.arrayBuffer()) : undefined;
    const headers = Object.fromEntries(request.headers);
    headers['accept-encoding'] = 'identity';
    if (body) headers['content-length'] = String(body.length);
    for (let hop = 0; ; hop++) {
      const timely = AbortSignal.timeout(20_000);
      const addresses = await allowedAddresses(
        deps,
        url,
        signal ? AbortSignal.any([signal, timely]) : timely,
      );
      const res = await connect(deps, url, addresses, signal, { method, headers, body, idleMs });
      const status = res.statusCode ?? 0;
      const location = res.headers.location;
      if (!REDIRECTS.has(status) || !location || redirect === 'manual')
        return answer(res, maxBytes);
      res.destroy();
      if (redirect === 'error' || !['GET', 'HEAD'].includes(method))
        throw new Error('the server tried to redirect');
      if (hop >= 5) throw new Error('more than 5 redirects');
      const next = parsePublicUrl(location, url.href);
      if (next.origin !== url.origin) {
        delete headers.authorization;
        delete headers.cookie;
      }
      url = next;
    }
  };
}

function answer(res: IncomingMessage, maxBytes: number): Response {
  const status = res.statusCode ?? 0;
  const headers = new Headers();
  for (const [name, values] of Object.entries(res.headersDistinct))
    if (name !== 'content-encoding' && name !== 'content-length')
      for (const value of values ?? []) headers.append(name, value);
  if (status < 200 || status === 204 || status === 205 || status === 304) {
    res.resume();
    return new Response(null, { status: status < 200 ? 502 : status, headers });
  }
  let size = 0;
  const limit = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      size += chunk.length;
      if (size > maxBytes) done(new Error(`larger than ${maxBytes} bytes`));
      else done(null, chunk);
    },
  });
  const limited = pipeline(decoded(res), limit, () => {});
  return new Response(Readable.toWeb(limited) as ReadableStream, { status, headers });
}

/** `pipeline` carries an error or a destroy from either stream to the other. */
function decoded(res: IncomingMessage): Readable {
  const encoding = (res.headers['content-encoding'] ?? '').trim().toLowerCase();
  const decoder =
    encoding === 'gzip' || encoding === 'x-gzip'
      ? createGunzip()
      : encoding === 'deflate'
        ? createInflate()
        : encoding === 'br'
          ? createBrotliDecompress()
          : null;
  return decoder ? pipeline(res, decoder, () => {}) : res;
}

async function readBody(
  res: IncomingMessage,
  { maxBytes, onOversize }: PublicFetchOptions,
): Promise<{ body: Buffer; truncated: boolean }> {
  const stream = decoded(res);
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      const room = maxBytes - size;
      if (chunk.length > room) {
        if (onOversize !== 'truncate') throw new Error(`larger than ${maxBytes} bytes`);
        chunks.push(chunk.subarray(0, room));
        return { body: Buffer.concat(chunks), truncated: true };
      }
      chunks.push(chunk);
      size += chunk.length;
    }
    return { body: Buffer.concat(chunks), truncated: false };
  } finally {
    res.destroy();
  }
}

function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason as Error);
    if (signal.aborted) abort();
    signal.addEventListener('abort', abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

const INTERNET: PublicFetchDeps = {
  resolve: async (hostname) =>
    (await dnsLookup(hostname, { all: true })).map(({ address }) => address),
  isAllowed: (ip) => isPublicAddress(ip),
};
/** Fetch a URL from the public internet, or throw (`BlockedUrlError` when we refuse to). A non-2xx
 *  answer is returned, not thrown. */
export const fetchPublic = createPublicFetch(INTERNET);
/** `fetch`, for the public internet only. */
export const publicRequest = createPublicRequest(INTERNET);
