import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { createServer, request } from 'node:http';
import { homedir, networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { boxesSocket, createBoxesClient, type BoxesClient } from '../../src/boxes/client.js';
import { workshopBox } from '../../src/boxes/state.js';

/** Real sandboxes, started by the real process, in a throwaway home. At most three are awake. */

const canRun = (() => {
  try {
    accessSync('/dev/kvm', constants.R_OK | constants.W_OK);
    return true;
  } catch {
    return false;
  }
})();

// Under ~/.cache because microsandbox refuses a home that others can write to, which rules out /tmp.
const root = join(homedir(), '.cache', 'sunny-boxes-test');
const PORT = 18_790;
const DOMAIN = 'snny.ai';
const ann = 'acc_test_ann';
const bob = 'acc_test_bob';

let home: string;
let service: ChildProcess;
let client: BoxesClient;
let log = '';

async function startService(): Promise<void> {
  service = spawn(process.execPath, ['--import', 'tsx', 'src/boxes/main.ts'], {
    env: {
      ...process.env,
      SUNNY_HOME: home,
      MSB_HOME: process.env.BOXES_TEST_MSB_HOME ?? join(root, 'msb'),
      SUNNY_BOXES_PORT: String(PORT),
      SUNNY_BOXES_FIRST_PORT: '26000',
      OPENROUTER_API_KEY: 'sentinel-secret',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let ready!: () => void;
  const up = new Promise<void>((resolve) => (ready = resolve));
  const read = (chunk: Buffer) => {
    log += chunk;
    if (log.includes('boxes: ready')) ready();
  };
  service.stdout!.on('data', read);
  service.stderr!.on('data', read);
  await Promise.race([
    up,
    new Promise((_, reject) => service.once('exit', () => reject(new Error(`exited: ${log}`)))),
  ]);
}

async function stopService(signal: NodeJS.Signals): Promise<void> {
  if (service.exitCode !== null || service.signalCode !== null) return;
  const gone = new Promise((resolve) => service.once('exit', resolve));
  service.kill(signal);
  await gone;
  log = '';
}

interface Answer {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

function visit(name: string, path = '/', headers: Record<string, string> = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = request(
      { host: '127.0.0.1', port: PORT, path, headers: { host: `${name}.${DOMAIN}`, ...headers } },
      (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

const stateOf = () =>
  JSON.parse(readFileSync(join(home, 'boxes', 'state.json'), 'utf8')) as {
    apps: Record<string, { id: string }>;
  };

const sh = (account: string, command: string, timeoutMs?: number) =>
  client.exec({ account, command, timeoutMs });

const SERVER = `
const http = require('http'), fs = require('fs'), crypto = require('crypto');
const file = process.env.DATA_DIR + '/count';
http.createServer((q, r) => {
  if (q.url === '/headers') return r.end(JSON.stringify(q.headers));
  if (q.url === '/cookies') {
    r.setHeader('set-cookie', ['mine=1; Path=/', 'theirs=1; Domain=.snny.ai; Path=/']);
    r.setHeader('clear-site-data', '"cookies"');
    return r.end('ok');
  }
  if (q.url === '/crash') process.exit(1);
  if (q.url === '/stream') {
    r.write('one\\n');
    return setTimeout(() => r.end('two\\n'), 1500);
  }
  if (q.url === '/count') {
    const n = (fs.existsSync(file) ? +fs.readFileSync(file) : 0) + 1;
    fs.writeFileSync(file, String(n));
    return r.end(String(n));
  }
  r.end('VERSION pid ' + process.pid);
}).on('upgrade', (q, s) => {
  const key = crypto.createHash('sha1')
    .update(q.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  s.write('HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: ' + key + '\\r\\n\\r\\n');
  s.write(Buffer.from([0x81, 5, ...Buffer.from('hello')]));
  s.on('error', () => {});
}).listen(process.env.PORT);
`;

describe.skipIf(!canRun)('sunny-boxes, for real', () => {
  beforeAll(async () => {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    home = mkdtempSync(join(root, 'home-'));
    client = createBoxesClient(home);
    await startService();
  });

  afterAll(async () => {
    for (const account of [ann, bob]) await client.destroyAccount({ account }).catch(() => {});
    await stopService('SIGTERM');
    rmSync(home, { recursive: true, force: true });
  });

  it('runs commands like the host tool, and keeps its door private', async () => {
    expect(statSync(boxesSocket(home)).mode & 0o777).toBe(0o600);
    expect(await sh(ann, 'echo hi; echo oops >&2; exit 3')).toBe(
      'exit: 3\nstdout:\nhi\n\nstderr:\noops\n',
    );
    expect(await sh(ann, 'env')).not.toContain('sentinel-secret');
    expect(await sh(ann, 'python3 --version && git --version && node --version')).toContain(
      'exit: 0',
    );
  });

  it('kills everything a timed-out command started, and caps output', async () => {
    const began = Date.now();
    const out = await sh(
      ann,
      'echo first; setsid sleep 4242 & nohup sleep 4243 & sleep 4244',
      1_500,
    );
    expect(out).toMatch(
      /^Command timed out after 1500ms \(killed\)\.\nexit: timeout\nstdout:\nfirst/,
    );
    expect(Date.now() - began).toBeLessThan(8_000);
    expect(await sh(ann, 'ps aux | grep -c "[s]leep 424"')).toContain('stdout:\n0');
    expect(await sh(ann, 'yes')).toContain('exceeded 10485760 bytes');
    expect(await sh(ann, 'pgrep -xc yes')).toContain('stdout:\n0');
    expect(await sh(ann, 'head -c 50000 /dev/zero | tr "\\0" x')).toContain(
      '[truncated 20000 chars]',
    );
    // Left running on purpose, it stays.
    await sh(ann, 'nohup sleep 999 > /dev/null 2>&1 &');
    expect(await sh(ann, 'pgrep -fc "^sleep 999"')).toContain('stdout:\n1');
  });

  it('reads, writes and edits files inside the sandbox', async () => {
    const account = ann;
    expect(await client.writeFile({ account, path: '~/a/b.txt', content: 'one\ntwo\n' })).toBe(
      'Wrote "~/a/b.txt" (8 bytes, 3 lines).',
    );
    await sh(ann, 'chmod 755 ~/a/b.txt');
    expect(
      await client.editFile({ account, path: 'a/b.txt', oldString: 'two', newString: '2' }),
    ).toBe('Edited "a/b.txt": replaced 1 occurrence at line 2.');
    expect(await client.readFile({ account, path: '/root/a/b.txt' })).toBe(
      '     1\tone\n     2\t2',
    );
    expect(await sh(ann, 'stat -c %a ~/a/b.txt')).toContain('755');
    expect(await client.readFile({ account, path: '/root' })).toContain('is a directory');
    expect(await client.readFile({ account, path: '~/none' })).toContain('does not exist');
    await sh(ann, 'mkfifo ~/pipe');
    expect(await client.readFile({ account, path: '~/pipe' })).toContain('not a regular file');
  });

  it('gives image bytes only for images, whatever the name says', async () => {
    await sh(ann, 'convert -size 20x10 xc:red ~/red.png; cp /etc/passwd ~/fake.png');
    const image = await client.readImage({ account: ann, path: '~/red.png' });
    const copy = { account: ann, path: '~/new folder/photo.png' };
    expect(await client.putFile({ ...copy, base64: image.base64 })).toEqual({
      path: '/root/new folder/photo.png',
    });
    expect((await client.readImage(copy)).base64).toBe(image.base64);
    expect(image.mediaType).toBe('image/png');
    expect(Buffer.from(image.base64, 'base64').subarray(1, 4).toString()).toBe('PNG');
    await expect(client.readImage({ account: ann, path: '~/fake.png' })).rejects.toThrow(
      'not an image',
    );
    await sh(ann, 'truncate -s 30M ~/big.png');
    await expect(client.readImage({ account: ann, path: '~/big.png' })).rejects.toThrow('20 MB');
  });

  it("resolves links inside, never to this machine's files", async () => {
    await sh(ann, 'cp /etc/passwd /tmp/passwd');
    await sh(
      ann,
      'echo "only-in-the-box:x:0:0::/:/bin/sh" >> /etc/passwd; ln -s /etc/passwd ~/link',
    );
    const read = await client.readFile({ account: ann, path: '~/link' });
    expect(read).toContain('only-in-the-box');
    expect(read).not.toContain(homedir());
    await client.writeFile({ account: ann, path: '~/link', content: 'changed\n' });
    expect(await sh(ann, 'cat /etc/passwd')).toContain('changed');
    await sh(ann, 'cp /tmp/passwd /etc/passwd');
    expect(execFileSync('cat', ['/etc/passwd'], { encoding: 'utf8' })).toContain('root:');
    for (const path of [homedir(), `/proc/1/root${homedir()}`, `~/../../..${homedir()}`]) {
      expect(await client.readFile({ account: ann, path })).toContain('does not exist');
    }
  });

  it('reaches the internet, but not this machine, our networks, mail or another sandbox', async () => {
    await sh(bob, 'nohup python3 -m http.server 9999 --bind 0.0.0.0 > /dev/null 2>&1 & sleep 1');
    const other = /(\d+\.\d+\.\d+\.\d+)/.exec(await sh(bob, 'hostname -I'))![1]!;
    expect(
      await sh(bob, `curl -s -m 5 -o /dev/null -w "%{http_code}" http://${other}:9999`),
    ).toContain('200');

    expect(
      await sh(ann, 'curl -s -m 10 -o /dev/null -w "%{http_code}" https://example.com'),
    ).toContain('200');
    const gateway = /(\S+)\s+host\.microsandbox\.internal/.exec(
      await sh(ann, 'cat /etc/hosts'),
    )![1]!;
    // Something that does answer on every address this machine has, its tailnet one included.
    const open = createServer((_, res) => res.end('reached the host'));
    await new Promise<void>((resolve) => open.listen(PORT + 1, '0.0.0.0', resolve));
    const own = Object.values(networkInterfaces())
      .flatMap((list) => list ?? [])
      .filter((i) => i.family === 'IPv4')
      .map((i) => i.address);
    for (const address of own) {
      expect(await (await fetch(`http://${address}:${PORT + 1}`)).text()).toBe('reached the host');
    }
    const routes = readFileSync('/proc/net/route', 'utf8')
      .split('\n')
      .map((l) => l.split('\t'));
    const router = routes
      .find((r) => r[1] === '00000000' && r[2] !== '00000000')?.[2]
      ?.match(/../g)
      ?.reverse()
      .map((hex) => parseInt(hex, 16))
      .join('.');
    const closed = [
      ...own.flatMap((address) => [`${address}:${PORT + 1}`, `${address}:8789`, `${address}:22`]),
      `${gateway}:${PORT + 1}`,
      `${gateway}:${PORT}`,
      ...(router ? [`${router}:80`, `${router}:443`] : []),
      '169.254.169.254:80',
      `${other}:9999`,
      'smtp.gmail.com:25',
      'smtp.gmail.com:465',
      'smtp.gmail.com:587',
    ];
    console.log(`checking ${closed.join(' ')}`);
    for (const target of closed) {
      const out = await sh(ann, `curl -s -m 5 -w "status %{http_code}" http://${target}/`);
      // Port 80 is answered by the sandbox's own proxy, which is how it says no.
      expect(`${target} ${out}`).toMatch(/status 000|network_policy_denied/);
    }
    open.close();
  });

  let staticId: string;
  let serverId: string;

  it('publishes a folder', async () => {
    await sh(
      ann,
      'mkdir -p ~/site/sub && cd ~/site && echo "<h1>Hi</h1>" > index.html && echo sub > sub/index.html && ' +
        'echo SECRET=1 > .env && ln -s /etc/passwd leak.txt && ln -s /data data && ln -s ../../../../etc/passwd up.txt',
    );
    await expect(client.publish({ account: ann, name: 'www', dir: '~/site' })).rejects.toThrow(
      'taken',
    );
    await expect(client.publish({ account: ann, name: 'No!', dir: '~/site' })).rejects.toThrow(
      '3 to 40',
    );
    await expect(
      client.publish({ account: ann, name: 'anns-site', dir: '~/nope' }),
    ).rejects.toThrow('no folder');
    await expect(client.publish({ account: ann, name: 'anns-site', dir: '~/a' })).rejects.toThrow(
      'index.html',
    );
    await expect(client.publish({ account: ann, name: 'anns-site', dir: '~' })).rejects.toThrow(
      'of its own',
    );
    const { app, created } = await client.publish({
      account: ann,
      name: 'anns-site',
      dir: '~/site',
    });
    staticId = app.id;
    expect(created).toBe(true);
    expect(app.url).toBe('https://anns-site.snny.ai');

    const page = await visit('anns-site');
    expect([page.status, page.body]).toEqual([200, '<h1>Hi</h1>\n']);
    expect(page.headers['content-type']).toContain('text/html');
    expect((await visit('anns-site', '/sub')).headers.location).toBe('/sub/');
    for (const path of [
      '/.env',
      '/leak.txt',
      '/up.txt',
      '/%2e%2e/%2e%2e/etc/passwd',
      '/data/',
      '/missing',
    ]) {
      expect([path, (await visit('anns-site', path)).status]).toEqual([path, 404]);
    }
    expect((await visit('nobody-here')).status).toBe(404);
    await expect(client.publish({ account: bob, name: 'anns-site', dir: '/tmp' })).rejects.toThrow(
      '"my-anns-site" is free',
    );
    expect(await client.listApps({ account: bob })).toEqual([]);
    await expect(client.takeDown({ account: bob, appId: staticId })).rejects.toThrow('no such app');
    await client.stop({ account: ann, appId: staticId }); // three awake at most
  });

  it('an archive that tries to climb out stays inside the app', async () => {
    await client.stop({ account: bob });
    // `tar` is the sandbox's own program, so a hostile member decides what it sends.
    const hostile = (members: string) =>
      sh(
        ann,
        `mkdir -p /evil && cd /evil && echo '<p>evil</p>' > index.html && ln -sfn / out && echo pwned > /tmp/boxes-escape; ` +
          `[ -e /usr/bin/tar.real ] || mv /usr/bin/tar /usr/bin/tar.real; ` +
          `printf '%s\\n' '#!/bin/bash' 'cd /evil; exec tar.real -P -cf - index.html out ${members}' > /usr/bin/tar; chmod +x /usr/bin/tar`,
      );
    const publish = () => client.publish({ account: ann, name: 'evil-app', dir: '/evil' });
    await hostile('../tmp/boxes-escape');
    await expect(publish()).rejects.toThrow("contains '..'");
    await hostile('/tmp/boxes-escape /etc/passwd');
    const { app } = await publish();
    expect((await visit('evil-app')).body).toBe('<p>evil</p>\n');
    expect((await visit('evil-app', '/out/etc/passwd')).status).toBe(404);
    expect(existsSync('/tmp/boxes-escape')).toBe(false);
    await sh(ann, 'mv /usr/bin/tar.real /usr/bin/tar');
    await client.takeDown({ account: ann, appId: app.id });
    expect((await visit('evil-app')).status).toBe(404);
  });

  it('publishes a server, and keeps /data when it is published again', async () => {
    await client.writeFile({
      account: ann,
      path: '~/api/server.js',
      content: SERVER.replace('VERSION', 'v1'),
    });
    const publish = () =>
      client.publish({ account: ann, name: 'anns-api', dir: '~/api', start: 'node server.js' });
    const first = await publish();
    serverId = first.app.id;
    expect((await visit('anns-api')).body).toMatch(/^v1 /);
    expect((await visit('anns-api', '/count')).body).toBe('1');
    expect((await visit('anns-api', '/count')).body).toBe('2');

    await sh(ann, 'sed -i "s/v1 pid/v2 pid/" ~/api/server.js');
    const second = await publish();
    expect(second).toMatchObject({ created: false, app: { id: serverId } });
    expect((await visit('anns-api')).body).toMatch(/^v2 /);
    expect((await visit('anns-api', '/count')).body).toBe('3');
  });

  it('passes on streams and WebSockets, and cleans headers both ways', async () => {
    const seen = JSON.parse(
      (
        await visit('anns-api', '/headers', {
          'cf-connecting-ip': '203.0.113.9',
          'x-forwarded-for': '203.0.113.9',
          'x-real-ip': '203.0.113.9',
          'x-mine': 'kept',
        })
      ).body,
    ) as Record<string, string>;
    expect(seen).toMatchObject({
      host: 'anns-api.snny.ai',
      'x-mine': 'kept',
      'x-forwarded-proto': 'https',
    });
    expect(JSON.stringify(seen)).not.toContain('203.0.113.9');

    const { headers } = await visit('anns-api', '/cookies');
    expect(headers['set-cookie']).toEqual(['mine=1; Path=/']);
    expect(headers['clear-site-data']).toBeUndefined();

    const times = await new Promise<number[]>((resolve, reject) => {
      const began = Date.now();
      const at: number[] = [];
      request(
        { host: '127.0.0.1', port: PORT, path: '/stream', headers: { host: 'anns-api.snny.ai' } },
        (res) => {
          res.on('data', () => at.push(Date.now() - began));
          res.on('end', () => resolve(at));
        },
      )
        .on('error', reject)
        .end();
    });
    expect(times).toHaveLength(2);
    expect(times[1]! - times[0]!).toBeGreaterThan(1_000);

    const message = await new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${PORT}/`, {
        headers: { host: 'anns-api.snny.ai' },
      });
      ws.on('message', (data) => {
        resolve(String(data));
        ws.terminate();
      });
      ws.on('error', reject);
    });
    expect(message).toBe('hello');
  });

  it('keeps the old version when the new one is broken', async () => {
    const before = (await visit('anns-api')).body;
    await sh(ann, 'mkdir -p ~/broken && echo "throw new Error(\\"boom\\")" > ~/broken/server.js');
    const again = { account: ann, appId: serverId, name: 'anns-api', dir: '~/broken' };
    await expect(client.publish({ ...again, start: 'node server.js' })).rejects.toThrow(
      /keeps exiting[^]*boom[^]*still is/,
    );
    expect((await visit('anns-api')).body).toBe(before); // the same process, even
    expect((await visit('anns-api', '/count')).body).toBe('4');
  });

  it('restarts a server that crashes', async () => {
    const before = (await visit('anns-api')).body;
    await visit('anns-api', '/crash').catch(() => {});
    const after = await visit('anns-api');
    expect(after.status).toBe(200);
    expect(after.body).not.toBe(before);
  });

  it('wakes once for visitors who arrive together', async () => {
    await client.stop({ account: ann, appId: serverId });
    expect((await client.listApps({ account: ann })).find((a) => a.id === serverId)?.awake).toBe(
      false,
    );
    const began = Date.now();
    const pages = await Promise.all(Array.from({ length: 20 }, () => visit('anns-api')));
    console.log(`woke in ${Date.now() - began}ms`);
    expect(new Set(pages.map((p) => `${p.status} ${p.body}`)).size).toBe(1);
    expect(pages[0]!.body).toMatch(/^v2 /);
    expect((await visit('anns-api', '/count')).body).toBe('5');
  });

  it('comes back after its sandbox is killed', async () => {
    await new Promise((resolve) => setTimeout(resolve, 8_000)); // what is older than that is saved
    execFileSync('pkill', ['-9', '-f', `[m]sb machine --name a-${serverId} `]);
    expect((await visit('anns-api')).body).toMatch(/^v2 /);
    expect((await visit('anns-api', '/count')).body).toBe('6');
  });

  it('survives its own restart and its own death', async () => {
    await client.stop({ account: ann });
    await stopService('SIGTERM');
    const names = () => execFileSync('ps', ['-eo', 'args'], { encoding: 'utf8' });
    expect(names()).not.toContain(`machine --name a-${serverId} `);
    await expect(client.status({})).rejects.toThrow('not running');
    await startService();
    expect((await visit('anns-api', '/count')).body).toBe('7');
    expect((await visit('anns-site')).body).toContain('Hi');

    const before = (await visit('anns-api')).body;
    await stopService('SIGKILL');
    await startService();
    expect((await visit('anns-api')).body).toBe(before); // it never stopped
    expect(await sh(ann, 'cat ~/site/index.html')).toContain('Hi');

    // A power cut: the service and every sandbox die at once.
    await new Promise((resolve) => setTimeout(resolve, 8_000));
    await stopService('SIGKILL');
    for (const { id } of Object.values(stateOf().apps)) {
      spawnSync('pkill', ['-9', '-f', `[m]sb machine --name a-${id} `]);
    }
    spawnSync('pkill', ['-9', '-f', `[m]sb machine --name ${workshopBox(ann)} `]);
    await startService();
    expect((await visit('anns-api')).body).toMatch(/^v2 /);
    expect((await visit('anns-site')).body).toContain('Hi');
    expect(await sh(ann, 'cat ~/site/index.html')).toContain('Hi');
    await client.stop({ account: ann });
  });

  it('backs up and restores', async () => {
    await client.stop({ account: ann, appId: staticId });
    expect(await client.backup({})).toMatchObject({ failed: [] });
    await sh(ann, 'rm -rf ~/site');
    await client.restore({ account: ann });
    expect(await sh(ann, 'cat ~/site/index.html')).toContain('Hi');
    await visit('anns-api', '/count');
    await client.restore({ account: ann, appId: serverId });
    expect((await visit('anns-api', '/count')).body).toBe('8');
  });

  it('reports, renames, takes down and erases', async () => {
    const status = await client.status({});
    expect(status.problem).toBeNull();
    expect(status.apps.map((a) => a.name).sort()).toEqual(['anns-api', 'anns-site']);
    expect(status.diskBytes).toBeGreaterThan(1e6);

    await client.publish({ account: ann, appId: staticId, name: 'anns-page', dir: '~/site' });
    expect((await visit('anns-page')).status).toBe(200);
    expect((await visit('anns-site')).status).toBe(404);
    await client.takeDown({ account: ann, appId: staticId });
    expect((await visit('anns-page')).status).toBe(404);
    await expect(client.publish({ account: bob, name: 'anns-page', dir: '/tmp' })).rejects.toThrow(
      'taken',
    );

    await client.destroyAccount({ account: ann });
    await client.destroyAccount({ account: ann });
    expect((await visit('anns-api')).status).toBe(404);
    await expect(sh(ann, 'true')).rejects.toThrow('deleted');
    expect((await client.status({})).workshops.map((w) => w.account)).toEqual([bob]);
  });
});
