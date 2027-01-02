import { createServer, type RequestListener, type Server } from 'node:http';
import { type AddressInfo } from 'node:net';
import type { networkInterfaces } from 'node:os';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BlockedUrlError,
  createPublicFetch,
  createPublicRequest,
  publicRequest,
  fetchPublic,
  isPublicAddress,
  parsePublicUrl,
} from './publicFetch.js';

const LIMIT = { maxBytes: 1_000_000 };

describe('isPublicAddress', () => {
  it.each([
    ['private', '10.0.0.1'],
    ['private', '172.16.0.1'],
    ['private', '172.31.255.255'],
    ['private', '192.168.4.42'],
    ['loopback', '127.0.0.1'],
    ['loopback', '127.255.255.254'],
    ['this network', '0.0.0.0'],
    ['link-local and metadata', '169.254.169.254'],
    ['CGNAT and tailnet', '100.64.0.1'],
    ['CGNAT and tailnet', '100.127.255.255'],
    ['Alibaba metadata', '100.100.100.200'],
    ['Oracle metadata', '192.0.0.192'],
    ['Azure host agent', '168.63.129.16'],
    ['benchmarking', '198.18.0.1'],
    ['documentation', '192.0.2.1'],
    ['documentation', '198.51.100.1'],
    ['documentation', '203.0.113.1'],
    ['multicast', '224.0.0.251'],
    ['reserved', '240.0.0.1'],
    ['broadcast', '255.255.255.255'],
    ['IPv6 unspecified', '::'],
    ['IPv6 loopback', '::1'],
    ['IPv6 link-local', 'fe80::1'],
    ['IPv6 link-local with zone', 'fe80::1%eth0'],
    ['public IPv6 with zone', '2606:4700::1111%eth0'],
    ['IPv6 site-local', 'fec0::1'],
    ['IPv6 unique local', 'fc00::1'],
    ['tailnet IPv6', 'fd7a:115c:a1e0::1'],
    ['AWS metadata IPv6', 'fd00:ec2::254'],
    ['IPv6 multicast', 'ff02::1'],
    ['IPv6 documentation', '2001:db8::1'],
    ['IPv6 documentation', '3fff::1'],
    ['mapped loopback', '::ffff:127.0.0.1'],
    ['mapped loopback in hex', '::ffff:7f00:1'],
    ['mapped private', '::ffff:192.168.1.1'],
    ['compatible loopback', '::127.0.0.1'],
    ['translated loopback', '::ffff:0:127.0.0.1'],
    ['NAT64 of private', '64:ff9b::10.0.0.1'],
    ['local NAT64', '64:ff9b:1::10.0.0.1'],
    ['6to4 of private', '2002:c0a8:101::1'],
    ['Teredo', '2001:0:4136:e378:8000:63bf:3fff:fdd2'],
    ['not an address', 'example.com'],
    ['empty', ''],
  ])('refuses %s: %s', (_class, ip) => {
    expect(isPublicAddress(ip, {})).toBe(false);
  });

  it.each([
    '1.1.1.1',
    '8.8.8.8',
    '100.63.255.255',
    '100.128.0.1',
    '172.15.0.1',
    '172.32.0.1',
    '192.167.1.1',
    '2606:4700:4700::1111',
    '2a00:1450:4001:80b::200e',
  ])('allows %s', (ip) => {
    expect(isPublicAddress(ip, {})).toBe(true);
  });

  it("refuses this home's own publicly routable range", () => {
    const iface = (address: string, cidr: string, family: 'IPv4' | 'IPv6') =>
      ({ address, cidr, family }) as never;
    const home: ReturnType<typeof networkInterfaces> = {
      eth0: [
        iface('2600:1700:aaaa:bb10::5', '2600:1700:aaaa:bb10::5/64', 'IPv6'),
        iface('8.20.30.40', '8.20.30.40/29', 'IPv4'),
      ],
    };
    expect(isPublicAddress('2600:1700:aaaa:bb10::99', home)).toBe(false); // same LAN
    expect(isPublicAddress('2600:1700:aaaa:bb22::1', home)).toBe(false); // another VLAN
    expect(isPublicAddress('2600:1700:aaaa:cc00::1', home)).toBe(true); // a neighbour
    expect(isPublicAddress('8.20.30.41', home)).toBe(false);
    expect(isPublicAddress('8.20.30.50', home)).toBe(true);
  });
});

describe('parsePublicUrl', () => {
  it.each([
    'file:///etc/passwd',
    'ftp://example.com/',
    'gopher://example.com/',
    'data:text/html,hi',
    'javascript:alert(1)',
    '/etc/passwd',
    '',
    'http://user:pass@example.com/',
    'http://user@example.com/',
    'http://example.com@127.0.0.1/',
  ])('refuses %s', (url) => {
    expect(() => parsePublicUrl(url)).toThrow(BlockedUrlError);
  });
});

describe('fetchPublic refuses without connecting', () => {
  it.each([
    'http://127.0.0.1:5544/',
    'http://127.1/',
    'http://2130706433/',
    'http://0x7f000001/',
    'http://0177.0.0.1/',
    'http://0x7f.0.0.1/',
    'http://１２７.０.０.１/',
    'http://127.0.0.1./',
    'http://%31%32%37.0.0.1/',
    'http://0/',
    'http://[::1]/',
    'http://[::ffff:127.0.0.1]/',
    'http://[0:0:0:0:0:ffff:c0a8:0101]/',
    'http://[fd7a:115c:a1e0::1]/',
    'http://169.254.169.254/latest/meta-data/',
    'http://localhost/',
  ])('%s', async (url) => {
    await expect(fetchPublic(url, LIMIT)).rejects.toThrow(/not on the public internet/);
  });
});

describe('fetching, against a local server', () => {
  let server: Server | undefined;
  afterEach(() => {
    server?.closeAllConnections();
    server?.close();
    server = undefined;
  });

  /** Names resolve to scripted answers; the last one repeats. 127.0.0.1 stands in for "a public
   *  address", and every other non-public address stays refused. */
  async function setup(handler: RequestListener, names: Record<string, string[][]> = {}) {
    server = createServer(handler);
    await new Promise<void>((done) => server!.listen(0, '127.0.0.1', done));
    const { port } = server.address() as AddressInfo;
    const lookups: string[] = [];
    const get = createPublicFetch({
      resolve: async (host) => {
        lookups.push(host);
        const answers = names[host] ?? [['127.0.0.1']];
        return answers.length > 1 ? answers.shift()! : answers[0]!;
      },
      isAllowed: (ip) => ip === '127.0.0.1' || isPublicAddress(ip, {}),
    });
    return { get, lookups, port, base: `http://site.test:${port}` };
  }

  it('returns the body, type, status and final URL, sending the real host name', async () => {
    let host: string | undefined;
    const { get, base, port } = await setup((req, res) => {
      host = req.headers.host;
      res.writeHead(404, { 'content-type': 'text/plain' }).end('hello');
    });
    const res = await get(`${base}/a`, LIMIT);
    expect({ ...res, body: res.body.toString() }).toEqual({
      url: `${base}/a`,
      status: 404,
      contentType: 'text/plain',
      body: 'hello',
      truncated: false,
    });
    expect(host).toBe(`site.test:${port}`);
  });

  it('refuses a name if any of its addresses is private', async () => {
    let hits = 0;
    const { get, base } = await setup((_req, res) => (hits++, res.end()), {
      'site.test': [['127.0.0.1', '192.168.1.10']],
    });
    await expect(get(base, LIMIT)).rejects.toThrow(BlockedUrlError);
    expect(hits).toBe(0);
  });

  it('rebinding: connects to the address it checked, asking for the name only once', async () => {
    const { get, base, lookups } = await setup((_req, res) => res.end('ok'), {
      'site.test': [['127.0.0.1'], ['10.0.0.1']],
    });
    expect((await get(base, LIMIT)).body.toString()).toBe('ok');
    expect(lookups).toEqual(['site.test']);
  });

  it('rebinding: a redirect back to the same name is checked again', async () => {
    let hits = 0;
    const { get, base, lookups } = await setup(
      (_req, res) => (hits++, res.writeHead(302, { location: '/again' }).end()),
      { 'site.test': [['127.0.0.1'], ['10.0.0.1']] },
    );
    await expect(get(base, LIMIT)).rejects.toThrow(BlockedUrlError);
    expect(lookups).toHaveLength(2);
    expect(hits).toBe(1);
  });

  it('follows a relative redirect', async () => {
    const { get, base } = await setup((req, res) => {
      if (req.url === '/a') res.writeHead(301, { location: 'b?x=1' }).end();
      else res.end(req.url);
    });
    const res = await get(`${base}/a`, LIMIT);
    expect(res.body.toString()).toBe('/b?x=1');
    expect(res.url).toBe(`${base}/b?x=1`);
  });

  it.each([
    'http://127.0.0.2/',
    'http://169.254.169.254/',
    'http://[::1]/',
    'http://0x0a000001/',
    '//192.168.1.1/admin',
    'http://inside.test/',
    'file:///etc/passwd',
    'http://u:p@site.test/',
  ])('refuses a redirect to %s', async (location) => {
    const { get, base } = await setup((_req, res) => res.writeHead(302, { location }).end(), {
      'inside.test': [['100.101.102.103']],
    });
    await expect(get(base, LIMIT)).rejects.toThrow(BlockedUrlError);
  });

  it('gives up on a redirect loop', async () => {
    let hits = 0;
    const { get, base } = await setup(
      (_req, res) => (hits++, res.writeHead(302, { location: '/' }).end()),
    );
    await expect(get(base, { ...LIMIT, maxRedirects: 2 })).rejects.toThrow('more than 2 redirects');
    expect(hits).toBe(3);
  });

  it('caps the size: an error by default, a partial body on request', async () => {
    const { get, base } = await setup((_req, res) => res.end('x'.repeat(5000)));
    await expect(get(base, { maxBytes: 1000 })).rejects.toThrow('larger than 1000 bytes');
    const res = await get(base, { maxBytes: 1000, onOversize: 'truncate' });
    expect([res.body.length, res.truncated]).toEqual([1000, true]);
    const exact = await get(base, { maxBytes: 5000 });
    expect([exact.body.length, exact.truncated]).toEqual([5000, false]);
  });

  it('decompresses, counting the size afterwards so a small bomb cannot expand', async () => {
    const big = Buffer.alloc(20_000_000);
    const { get, base } = await setup((req, res) => {
      if (req.url === '/br') {
        res.writeHead(200, { 'content-encoding': 'br' }).end(brotliCompressSync('bonjour'));
      } else res.writeHead(200, { 'content-encoding': 'gzip' }).end(gzipSync(big));
    });
    expect((await get(`${base}/br`, LIMIT)).body.toString()).toBe('bonjour');
    await expect(get(base, LIMIT)).rejects.toThrow('larger than');
  });

  it('times out on a silent server, a trickling body and a slow resolver', async () => {
    const { get, base } = await setup((req, res) => {
      if (req.url === '/trickle') {
        const timer = setInterval(() => res.write('x'), 20);
        res.on('close', () => clearInterval(timer));
      }
    });
    const opts = { ...LIMIT, timeoutMs: 150 };
    await expect(get(base, opts)).rejects.toThrow('timed out');
    await expect(get(`${base}/trickle`, opts)).rejects.toThrow('timed out');
    const stuck = createPublicFetch({
      resolve: () => new Promise(() => {}),
      isAllowed: () => true,
    });
    await expect(stuck(base, opts)).rejects.toThrow('timed out');
  });

  it('fails cleanly when the server hangs up', async () => {
    const { get, base } = await setup((req) => req.socket.destroy());
    await expect(get(base, LIMIT)).rejects.toThrow();
  });

  it('ignores a proxy from the environment', async () => {
    const { get, base } = await setup((_req, res) => res.end('direct'));
    const before = process.env.http_proxy;
    process.env.http_proxy = 'http://127.0.0.1:1';
    try {
      expect((await get(base, LIMIT)).body.toString()).toBe('direct');
    } finally {
      if (before === undefined) delete process.env.http_proxy;
      else process.env.http_proxy = before;
    }
  });
});

describe('publicRequest', () => {
  let server: Server | undefined;
  afterEach(() => {
    server?.closeAllConnections();
    server?.close();
  });
  async function serve(handler: RequestListener, opts?: { idleMs?: number; maxBytes?: number }) {
    server = createServer(handler);
    await new Promise<void>((done) => server!.listen(0, '127.0.0.1', done));
    const { port } = server.address() as AddressInfo;
    const request = createPublicRequest(
      {
        resolve: async (host) => [host === 'inside.test' ? '192.168.1.1' : '127.0.0.1'],
        isAllowed: (ip) => ip === '127.0.0.1',
      },
      opts,
    );
    return { request, port, base: `http://site.test:${port}` };
  }

  it('refuses this machine and the home network, without connecting', async () => {
    let hits = 0;
    const { port } = await serve((_req, res) => {
      hits++;
      res.end();
    });
    for (const url of [
      `http://127.0.0.1:${port}/`,
      `http://localhost:${port}/`,
      'http://10.0.0.1/',
    ])
      await expect(publicRequest(url, { method: 'POST', body: '{}' })).rejects.toThrow(
        BlockedUrlError,
      );
    expect(hits).toBe(0);
  });

  it('sends the method, headers and body, and returns an error status', async () => {
    const { request, base } = await serve((req, res) => {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => {
        res.writeHead(401, { 'www-authenticate': 'Bearer x', 'content-type': 'text/plain' });
        res.end([req.method, req.headers.authorization, body].join(' '));
      });
    });
    const res = await request(base, {
      method: 'POST',
      headers: { authorization: 'Bearer t' },
      body: new URLSearchParams({ a: '1' }),
    });
    expect([res.status, res.headers.get('www-authenticate')]).toEqual([401, 'Bearer x']);
    expect(await res.text()).toBe('POST Bearer t a=1');
  });

  it('streams, and stops when the caller does', async () => {
    let closed!: () => void;
    const gone = new Promise<void>((done) => (closed = done));
    const { request, base } = await serve((_req, res) => {
      res.on('close', closed);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: 1\n\n'); // and never ends
    });
    const stop = new AbortController();
    const reader = (await request(base, { signal: stop.signal })).body!.getReader();
    expect(Buffer.from((await reader.read()).value!).toString()).toBe('data: 1\n\n');
    stop.abort();
    await expect(reader.read()).rejects.toThrow();
    await gone;
  });

  it('takes an empty answer', async () => {
    const { request, base } = await serve((_req, res) => res.writeHead(204).end());
    expect((await request(base, { method: 'DELETE' })).status).toBe(204);
  });

  it('gives up on silence and on too much', async () => {
    const { request, base } = await serve(
      (req, res) => {
        if (req.url === '/big') res.end('x'.repeat(200));
      },
      { idleMs: 50, maxBytes: 100 },
    );
    await expect(request(base)).rejects.toThrow('nothing arrived');
    await expect((await request(`${base}/big`)).text()).rejects.toThrow();
  });

  it('checks every redirect, follows only reads, and leaves the login behind', async () => {
    const { request, base, port } = await serve((req, res) => {
      if (req.url === '/in') res.writeHead(302, { location: 'http://inside.test/' }).end();
      else if (req.url === '/on')
        res.writeHead(302, { location: `http://other.test:${port}/end` }).end();
      else res.end(`auth: ${req.headers.authorization}`);
    });
    const headers = { authorization: 'Bearer t' };
    await expect(request(`${base}/in`)).rejects.toThrow(BlockedUrlError);
    expect(await (await request(`${base}/on`, { headers })).text()).toBe('auth: undefined');
    await expect(request(`${base}/on`, { method: 'POST' })).rejects.toThrow('redirect');
    await expect(request(`${base}/on`, { redirect: 'error' })).rejects.toThrow('redirect');
  });
});
