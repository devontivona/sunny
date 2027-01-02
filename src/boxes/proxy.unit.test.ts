import { request } from 'node:http';
import { createServer, type AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { createProxy, requestHeaders, responseHeaders, siteName } from './proxy.js';

describe('siteName', () => {
  it('is the one label under our domain, or nothing', () => {
    expect(siteName('lunch.snny.ai', 'snny.ai')).toBe('lunch');
    expect(siteName('LUNCH.snny.ai:443', 'snny.ai')).toBe('lunch');
    for (const host of [
      'snny.ai',
      'a.b.snny.ai',
      'lunch.evilsnny.ai',
      'lunch.snny.ai.evil.com',
      '.snny.ai',
      '127.0.0.1:8790',
      '',
      undefined,
    ]) {
      expect([host, siteName(host, 'snny.ai')]).toEqual([host, null]);
    }
  });
});

describe('headers', () => {
  it("don't tell an app who is visiting", () => {
    expect(
      requestHeaders({
        host: 'lunch.snny.ai',
        cookie: 'a=1',
        origin: 'https://lunch.snny.ai',
        'cf-connecting-ip': '1.2.3.4',
        'cf-ray': 'x',
        'x-forwarded-for': '1.2.3.4',
        'x-real-ip': '1.2.3.4',
        'true-client-ip': '1.2.3.4',
        forwarded: 'for=1.2.3.4',
        connection: 'keep-alive, x-secret-hop',
        'x-secret-hop': '1',
        'transfer-encoding': 'chunked',
      }),
    ).toEqual({
      host: 'lunch.snny.ai',
      cookie: 'a=1',
      origin: 'https://lunch.snny.ai',
      'x-forwarded-proto': 'https',
    });
  });

  it("don't let an app touch cookies outside its own name", () => {
    expect(
      responseHeaders({
        'content-type': 'text/html',
        'clear-site-data': '"cookies"',
        'set-cookie': [
          'a=1; Path=/',
          'b=1; Domain=snny.ai',
          'c=1;domain=.snny.ai; Path=/',
          'd=1; DOMAIN = lunch.snny.ai',
          'e=domain; Path=/domain',
        ],
      }),
    ).toEqual({
      'content-type': 'text/html',
      'set-cookie': ['a=1; Path=/', 'e=domain; Path=/domain'],
    });
    expect(responseHeaders({ 'set-cookie': ['b=1; Domain=snny.ai'] })).toEqual({});
  });
});

describe('a hostile app', () => {
  it('gets its visitor a 502, and the next one is still served', async () => {
    let answer = '';
    const app = createServer((socket) => {
      socket.on('error', () => {});
      socket.once('data', () => socket.end(answer));
    });
    await new Promise<void>((resolve) => app.listen(0, '127.0.0.1', resolve));
    const { port } = app.address() as AddressInfo;
    const site = { reach: async () => port, touch() {}, doubt() {}, hitLimit() {} };
    const proxy = createProxy({ domain: 'snny.ai', find: () => site });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const visit = (headers: Record<string, string> = {}) =>
      new Promise<number>((resolve, reject) => {
        const to = { host: '127.0.0.1', port: (proxy.address() as AddressInfo).port };
        request({ ...to, headers: { host: 'x-y.snny.ai', ...headers } }, (res) => {
          res.resume();
          res.on('close', () => resolve(res.statusCode!));
        })
          .on('error', reject)
          .end();
      });
    const ws = { connection: 'Upgrade', upgrade: 'websocket' };
    for (const bad of [
      '',
      'garbage\r\n\r\n',
      'HTTP/1.1 000 Zero\r\ncontent-length: 0\r\n\r\n',
      'HTTP/1.1 099 Low\r\ncontent-length: 0\r\n\r\n',
      'HTTP/1.1 200 OK\r\nx-bad: a\x01b\r\ncontent-length: 0\r\n\r\n',
      'HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: upgrade\r\n\r\n',
    ]) {
      answer = bad;
      expect([bad, await visit()]).toEqual([bad, 502]);
      if (!bad.includes(' 101 ')) await visit(ws).catch(() => {});
    }
    answer = 'HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n';
    expect(await visit()).toBe(200);
    proxy.closeAllConnections();
    proxy.close();
    app.close();
  });
});
