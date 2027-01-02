import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakeVmHost } from '../../tests/fakes/vmHost.js';
import { runBoxes } from '../cli/boxes.js';
import { boxesSocket, createBoxesClient, type BoxesClient } from './client.js';
import { createProxy } from './proxy.js';
import { boxesLine } from './report.js';
import { serveApi } from './server.js';
import { Boxes } from './service.js';
import { workshopBox } from './state.js';
import type { RunOptions } from './vm.js';

const FIRST_PORT = 27_000;
const ann = 'acc_ann';
const bob = 'acc_bob';

/** The real service, API, client and proxy over pretend sandboxes, whose app servers are in here. */
describe('sunny-boxes', () => {
  let home: string;
  let host: FakeVmHost;
  let boxes: Boxes;
  let api: Server;
  let sites: Server;
  let client: BoxesClient;
  const servers = new Map<number, Server>();
  /** What a newly published app's server does. */
  let appStatus = 200;
  let folder = 'index';

  const portOf = (o: RunOptions, box: string) => {
    const app = Object.values(boxes.store.data.apps).find((a) => `a-${a.id}` === box)!;
    return app.ports[Number(o.env!.PORT) - 8080]!;
  };

  const start = async () => {
    boxes = new Boxes(host, {
      dir: join(home, 'boxes'),
      vmDir: join(home, 'msb'),
      domain: 'snny.ai',
      firstPort: FIRST_PORT,
      startMs: 700,
    });
    api = await serveApi(boxes, boxesSocket(home));
    await boxes.start();
    sites = createProxy({
      domain: 'snny.ai',
      find: (name) => boxes.site(name),
      maxBodyBytes: 1_000,
      maxPerMinute: 30,
    });
    await new Promise<void>((resolve) => sites.listen(0, '127.0.0.1', resolve));
  };
  const stop = async () => {
    await boxes.close();
    sites.closeAllConnections();
    sites.close();
    await new Promise((resolve) => api.close(resolve));
    for (const s of servers.values()) {
      s.closeAllConnections();
      s.close();
    }
    servers.clear();
  };

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'boxes-'));
    appStatus = 200;
    folder = 'index';
    host = new FakeVmHost();
    host.onRun = async (box, argv, opts) => {
      const line = argv.join(' ');
      if (line.includes('du -sb')) {
        await opts.onOutput?.(Buffer.from(`/root/site\n1000\n${folder}\n`), 'stdout');
      } else if (line.includes('setsid bash')) {
        const status = appStatus;
        const server = createServer((q, r) => {
          r.statusCode = status;
          q.resume();
          q.on('end', () => r.end(`release ${argv.at(-2)} ${q.method}`));
        });
        const port = portOf(opts, box);
        servers.get(port)?.close();
        servers.set(port, server);
        await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
      } else if (line.includes('echo hello')) {
        await opts.onOutput?.(Buffer.from('hello\n'), 'stdout');
      }
      return { code: 0, timedOut: false };
    };
    client = createBoxesClient(home);
    await start();
  });
  afterEach(async () => {
    await stop();
    rmSync(home, { recursive: true, force: true });
  });

  const visit = (name: string, opts: { method?: string; body?: string } = {}) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const { port } = sites.address() as { port: number };
      const req = request(
        { host: '127.0.0.1', port, method: opts.method, headers: { host: `${name}.snny.ai` } },
        (res) => {
          let body = '';
          res.on('data', (c) => (body += c));
          res.on('end', () => resolve({ status: res.statusCode!, body }));
        },
      );
      req.on('error', reject);
      req.end(opts.body);
    });
  const publish = (account: string, name: string, appId?: string) =>
    client.publish({ account, name, dir: '~/site', appId });

  it('gives each account a workshop of its own, named from a hash of the id', async () => {
    expect(await client.exec({ account: ann, command: 'echo hello' })).toBe(
      'exit: 0\nstdout:\nhello\n',
    );
    await client.writeFile({ account: bob, path: 'note.txt', content: 'mine' });
    expect(await client.readFile({ account: bob, path: '~/note.txt' })).toBe('     1\tmine');
    expect(await client.readFile({ account: ann, path: '~/note.txt' })).toContain('does not exist');
    expect(workshopBox('../../x')).toMatch(/^w-[0-9a-f]{24}$/);
    await expect(client.exec({ account: '', command: 'x' })).rejects.toThrow('account');
  });

  it('passes plain errors through the socket, and says so when nothing is there', async () => {
    host.broken = 'no access to /dev/kvm';
    await expect(client.exec({ account: ann, command: 'x' })).rejects.toMatchObject({
      code: 'unavailable',
      message: 'Sandboxes are off: no access to /dev/kvm.',
    });
    host.broken = null;
    host.onBoot = () => Promise.reject(new Error('/home/someone/secret path'));
    await expect(client.exec({ account: ann, command: 'x' })).rejects.toThrow(
      'The sandbox had a problem. Try again.',
    );
    await expect(
      createBoxesClient(join(home, 'nowhere')).exec({ account: ann, command: 'x' }),
    ).rejects.toMatchObject({ code: 'unavailable' });
    await expect(serveApi(boxes, boxesSocket(home))).rejects.toThrow('already running');
  });

  it('publishes, replaces and takes down', async () => {
    const { app, created } = await publish(ann, 'lunch');
    expect(created).toBe(true);
    expect((await visit('lunch')).body).toContain('/releases/1 ');
    expect(await publish(ann, 'lunch')).toMatchObject({ created: false, app: { id: app.id } });
    expect((await visit('lunch')).body).toContain('/releases/2 ');
    await expect(publish(bob, 'lunch')).rejects.toThrow('"lunch" is taken');
    await expect(publish(bob, 'dinner', app.id)).rejects.toThrow('no such app');

    await client.takeDown({ account: ann, appId: app.id });
    expect((await visit('lunch')).status).toBe(404);
    await expect(publish(bob, 'lunch')).rejects.toThrow('taken'); // held for 30 days
    await publish(ann, 'lunch'); // but not from its own owner
  }, 20_000);

  it('keeps the old version, name and all, when a new one does not work', async () => {
    const { app } = await publish(ann, 'lunch');
    appStatus = 500;
    await expect(publish(ann, 'brunch', app.id)).rejects.toThrow(/answered 500[^]*still is/);
    expect((await visit('lunch')).body).toContain('/releases/1 ');
    expect((await visit('brunch')).status).toBe(404);
  });

  it('leaves nothing behind when a first publish fails', async () => {
    appStatus = 500;
    await expect(publish(ann, 'lunch')).rejects.toThrow('answered 500');
    expect(await client.listApps({})).toEqual([]);
    expect([...host.disks.keys()].filter((n) => n.startsWith('a-'))).toEqual([]);
    folder = '';
    await expect(publish(ann, 'lunch')).rejects.toThrow('no index.html');
  });

  it('gives two people the same new name only once', async () => {
    const both = await Promise.allSettled([publish(ann, 'lunch'), publish(bob, 'lunch')]);
    expect(both.map((r) => r.status)).toEqual(['fulfilled', 'rejected']);
  });

  it('stops at 10 apps each', async () => {
    const { data } = boxes.store;
    const { app } = await publish(ann, 'app-0');
    for (let i = 1; i < 10; i++) {
      data.apps[`x${i}`] = { ...data.apps[app.id]!, id: `x${i}`, name: `app-${i}` };
    }
    await expect(publish(ann, 'one-more')).rejects.toThrow('more than 10 apps');
    const status = await client.status({});
    expect(status.limits).toEqual([{ account: ann, what: '10 apps', times: 1 }]);
    expect(boxesLine(status, () => 'Ann')).toMatch(/10 apps live\. Hit a limit: Ann: 10 apps\.$/);
    for (let i = 1; i < 10; i++) delete data.apps[`x${i}`];
  });

  it('wakes an app for a visitor, once, and after its own restart', async () => {
    const { app } = await publish(ann, 'lunch');
    const close = () => {
      for (const s of servers.values()) s.close();
    };
    await client.stop({ account: ann, appId: app.id });
    close();
    host.log.length = 0;
    const pages = await Promise.all([visit('lunch'), visit('lunch'), visit('lunch')]);
    expect(pages.map((p) => p.status)).toEqual([200, 200, 200]);
    expect(host.log).toEqual([`boot a-${app.id}`]);

    await stop();
    await start();
    expect((await visit('lunch')).body).toContain('/releases/1 ');
    expect(await client.listApps({ account: ann })).toMatchObject([{ name: 'lunch', awake: true }]);
  });

  it('caps bodies and visits', async () => {
    await publish(ann, 'lunch');
    expect((await visit('lunch', { method: 'POST', body: 'x'.repeat(900) })).body).toContain(
      'POST',
    );
    expect((await visit('lunch', { method: 'POST', body: 'x'.repeat(1_100) })).status).toBe(413);
    const statuses = new Set<number>();
    for (let i = 0; i < 40; i++) statuses.add((await visit('lunch')).status);
    expect(statuses).toEqual(new Set([200, 429]));
  });

  it('erases an account for good, and finishes the job after a crash', async () => {
    await client.exec({ account: ann, command: 'x' });
    await publish(ann, 'lunch');
    await client.exec({ account: bob, command: 'x' });
    const destroy = host.destroy.bind(host);
    host.destroy = () => Promise.reject(new Error('stuck'));
    await expect(client.destroyAccount({ account: ann })).rejects.toThrow();
    expect((await visit('lunch')).status).toBe(404); // gone for visitors already
    await expect(client.exec({ account: ann, command: 'x' })).rejects.toThrow('deleted');

    await stop();
    host.destroy = destroy;
    await start();
    expect([...host.disks.keys()]).toEqual([workshopBox(bob)]);
    await client.destroyAccount({ account: ann }); // Sunny may ask again
    expect(readFileSync(join(home, 'boxes', 'state.json'), 'utf8')).not.toContain(ann);
  });

  it('will not start from a state file it cannot read', () => {
    writeFileSync(join(home, 'state.json'), '{"version": 1');
    expect(() => new Boxes(host, { dir: home, vmDir: home, domain: 'snny.ai' })).toThrow();
  });

  it('answers owners on the command line', async () => {
    const people = [{ id: ann, name: 'Ann' }];
    const run = (...args: string[]) => runBoxes(client, people, args);
    await client.exec({ account: ann, command: 'x' });
    await publish(ann, 'lunch');
    expect(await run('status')).toMatch(/awake .*Ann \(acc_ann\)[^]*https:\/\/lunch\.snny\.ai/);
    expect(await run('stop', 'ann')).toBe('Stopped the workshop of Ann (acc_ann).');
    expect(await run('stop', 'lunch')).toBe('Stopped https://lunch.snny.ai.');
    expect(await run('status')).toMatch(/asleep .*Ann/);
    await expect(run('take-down', 'dinner')).rejects.toThrow('no app called');
    await expect(run('nonsense')).rejects.toThrow('usage');
    expect(await run('take-down', 'lunch')).toBe('Took down https://lunch.snny.ai.');
    expect(await run('delete', 'Ann')).toContain('Deleted');
    expect(boxesLine(await client.status({}), String)).toBeNull();
  });
});
