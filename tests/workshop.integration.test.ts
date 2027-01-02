import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { asSchema } from '@ai-sdk/provider-utils';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { accountsOf, initAccounts, signUp, type Account } from '../src/accounts/index.js';
import { deleteAccount, finishErasures, type EraseDeps } from '../src/accounts/erase.js';
import { MEMBER_AUTHORITY, OWNER_AUTHORITY } from '../src/agent/audience.js';
import { execAppList } from '../src/agent/tools/apps.js';
import { sendableMedia } from '../src/app-channel/ownership.js';
import { listApps } from '../src/apps/index.js';
import { boxesSocket, createBoxesClient } from '../src/boxes/client.js';
import { serveApi } from '../src/boxes/server.js';
import { Boxes } from '../src/boxes/service.js';
import { workshopBox } from '../src/boxes/state.js';
import type { SunnyConfig } from '../src/config/index.js';
import { FileScheduleRegistry } from '../src/scheduler/index.js';
import {
  appPublishStep,
  appWriteStep,
  bashStep,
  fileEditStep,
  fileReadStep,
  fileWriteStep,
  grantTools,
  viewImageStep,
} from '../workflows/runShell.js';
import { createTestDb, type TestDb } from './db.js';
import { makeConfig } from './factories.js';
import { FakeGateway } from './fakes/gateway.js';
import { FakeVmHost } from './fakes/vmHost.js';

/** A member's shell, files and apps: the run's real steps and the real service, over pretend sandboxes.
 *  What matters most is that nothing a member's run does can land on this machine. */

const RUNTIME_KEY = Symbol.for('sunny.runtime');
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

let t: TestDb;
let config: SunnyConfig;
let rt: Record<string, unknown>;
let host: FakeVmHost;
let boxes: Boxes;
let api: Server | null = null;
const sites = new Map<number, Server>();
let ada: Account;
let bo: Account;
const as = (account: Account) => ({ accountId: account.id });
const disk = (account: Account) => host.disks.get(workshopBox(account.id));

beforeAll(async () => {
  t = await createTestDb();
  config = makeConfig({ owner: { name: 'Devon', identities: ['+15550000001'] } });
  await initAccounts(t.db, config);
  const join_ = (identity: string, name: string) =>
    signUp(t.db, config, { identity, name, timezone: 'UTC' });
  await join_('+15550000003', 'Ada');
  await join_('+15550000004', 'Bo');
  [ada, bo] = ['Ada', 'Bo'].map(
    (n) =>
      accountsOf(config)
        .all()
        .find((a) => a.name === n)!,
  ) as [Account, Account];
});
afterAll(() => t.teardown());

async function startBoxes(): Promise<void> {
  const dir = join(config.runtimeDir, 'boxes');
  boxes = new Boxes(host, {
    dir,
    vmDir: join(dir, 'msb'),
    domain: 'snny.ai',
    firstPort: 27_500,
    startMs: 700,
  });
  api = await serveApi(boxes, boxesSocket(config.runtimeDir));
  await boxes.start();
}
async function stopBoxes(): Promise<void> {
  if (!api) return;
  await boxes.close();
  await new Promise((resolve) => api!.close(resolve));
  api = null;
}

beforeEach(async () => {
  rt = { db: t.db, config, gateway: new FakeGateway() };
  (globalThis as Record<symbol, unknown>)[RUNTIME_KEY] = Promise.resolve(rt);
  host = new FakeVmHost();
  host.onRun = async (box, argv, opts) => {
    const line = argv.join(' ');
    if (line.includes('du -sb'))
      await opts.onOutput?.(Buffer.from('/root/site\n9\nindex\n'), 'stdout');
    else if (line.includes('setsid bash')) {
      const app = Object.values(boxes.store.data.apps).find((a) => `a-${a.id}` === box)!;
      const port = app.ports[Number(opts.env!.PORT) - 8080]!;
      const server = createServer((_, r) => r.end('hi'));
      sites.get(port)?.close();
      sites.set(port, server);
      await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
    } else await opts.onOutput?.(Buffer.from('in the sandbox'), 'stdout');
    return { code: 0, timedOut: false };
  };
  mkdirSync(join(config.runtimeDir, 'boxes'), { recursive: true });
  await startBoxes();
});
afterEach(async () => {
  await stopBoxes();
  for (const s of sites.values()) {
    s.closeAllConnections();
    s.close();
  }
  sites.clear();
  delete (globalThis as Record<symbol, unknown>)[RUNTIME_KEY];
});

describe('the shell and files', () => {
  it('are a member’s own sandbox, and this host for an owner', async () => {
    const mark = join(config.runtimeDir, 'mark');
    expect(await bashStep({ command: `echo x > ${mark}` }, as(ada))).toContain('in the sandbox');
    expect(existsSync(mark)).toBe(false);
    await bashStep({ command: `echo x > ${mark}` }, { accountId: 'owner' });
    expect(readFileSync(mark, 'utf8')).toBe('x\n');

    // A path on this host is only ever a path in there.
    expect(await fileReadStep({ path: mark }, as(ada))).toContain('does not exist');
    expect((await viewImageStep(mark, as(ada))).status).toBe('error');
    await fileWriteStep({ path: mark, content: 'mine' }, as(ada));
    await fileEditStep({ path: mark, old_string: 'mine', new_string: 'changed' }, as(ada));
    expect(await fileReadStep({ path: mark }, as(ada))).toContain('changed');
    expect(readFileSync(mark, 'utf8')).toBe('x\n');
    expect(await fileReadStep({ path: mark }, as(bo))).toContain('does not exist');
  });

  const everyTool = (path: string, ref?: { accountId?: string }) =>
    Promise.all([
      bashStep({ command: `rm ${path}` }, ref),
      fileReadStep({ path }, ref),
      fileWriteStep({ path, content: 'gone' }, ref),
      fileEditStep({ path, old_string: 'keep', new_string: 'gone' }, ref),
      viewImageStep(path, ref).then((v) => `ERROR: ${v.status === 'error' ? v.error : ''}`),
      appPublishStep({ name: 'x-app', dir: path }, ref),
    ]);

  it('refuse, and never use this host instead, when there is nowhere else', async () => {
    const path = join(config.runtimeDir, 'keep');
    writeFileSync(path, 'keep');
    await stopBoxes();
    for (const answer of await everyTool(path, as(ada)))
      expect(answer).toMatch(/^ERROR.*not running/);
    for (const ref of [undefined, {}, { accountId: 'acc_gone' }])
      for (const answer of await everyTool(path, ref)) expect(answer).toMatch(/^ERROR/);
    expect(readFileSync(path, 'utf8')).toBe('keep');
  });

  it('refuse a role they don’t know', async () => {
    const path = join(config.runtimeDir, 'keep');
    writeFileSync(path, 'keep');
    const { role } = ada;
    const live = accountsOf(config).byId(ada.id)!;
    (live as { role: string }).role = 'guest';
    try {
      for (const answer of await everyTool(path, as(ada))) expect(answer).toMatch(/^ERROR/);
    } finally {
      (live as { role: string }).role = role;
    }
    expect(readFileSync(path, 'utf8')).toBe('keep');
    expect(host.log).toEqual([]);
  });

  it('are stood in for in evals, whoever it is', async () => {
    rt.hostToolOverride = (tool: string) => `stub ${tool}`;
    expect(await bashStep({ command: 'x' }, as(ada))).toBe('stub bash');
    expect(await appPublishStep({ name: 'abc', dir: '~/site' }, as(ada))).toBe('stub app_publish');
    expect(host.log).toEqual([]);
  });

  it('come with no way to ask for a credential', () => {
    const tools = (role: 'owner' | 'member') =>
      grantTools(role === 'owner' ? OWNER_AUTHORITY : MEMBER_AUTHORITY, {
        ref: {},
        role,
        runsThreadId: null,
        tasks: { unattended: false },
      }) as Record<string, { description: string; inputSchema: never }>;
    const member = tools('member');
    const takes = (t_: { inputSchema: never }) =>
      Object.keys((asSchema(t_.inputSchema).jsonSchema as { properties: object }).properties);
    expect(takes(member.bash!)).toEqual(['command', 'cwd', 'timeout_ms']);
    expect(takes(tools('owner').bash!)).toContain('credentials');
    expect(takes(member.app_write!)).not.toContain('url');
    expect(tools('owner')).not.toHaveProperty('app_publish');
    expect(member).not.toHaveProperty('credential_manage');
    expect(takes(member.mcp_manage!)).not.toContain('auth_credential');
    for (const { description } of Object.values(member))
      expect(description).not.toMatch(/~\/\.sunny|SUNNY_REPO|credential_manage/);
  });
});

it('a member can look at and send an image they made, and nothing else', async () => {
  await bashStep({ command: 'draw' }, as(ada));
  disk(ada)!.set('/root/cake.png', PNG);
  disk(ada)!.set('/root/notes.png', Buffer.from('not an image'));
  expect(await viewImageStep('~/cake.png', as(ada))).toMatchObject({
    status: 'ok',
    path: '/root/cake.png',
    mediaType: 'image/png',
  });
  const copy = await sendableMedia(t.db, config, ada, '/root/cake.png');
  expect(readFileSync(copy)).toEqual(PNG);
  await expect(sendableMedia(t.db, config, ada, '~/notes.png')).rejects.toThrow('not an image');
  await expect(sendableMedia(t.db, config, bo, '/root/cake.png')).rejects.toThrow('no file');
  await expect(sendableMedia(t.db, config, ada, copy)).rejects.toThrow('no file');
});

describe('apps', () => {
  const idOf = (text: string) => /\[([0-9a-f]{8})\]/.exec(text)![1]!;
  const publish = (who: Account, more: object = {}) =>
    appPublishStep({ name: 'cake-club', dir: '~/site', title: 'Cake Club', ...more }, as(who));
  const mine = (who: Account) => listApps(t.db, who.id);

  it('go up, change, and come down with what is on their list', async () => {
    const first = await publish(ada, { emoji: '🎂', notes: 'in ~/apps/cake' });
    expect(first).toContain('https://cake-club.snny.ai/');
    expect(first).toContain('Anyone with that address can open it');
    const id = idOf(first);
    expect(await mine(ada)).toMatchObject([{ id, name: 'Cake Club', emoji: '🎂' }]);

    // Again by id, and again as a step would be repeated: one app, one place on the list.
    for (const more of [{ app_id: id, title: undefined }, {}]) {
      const again = await publish(ada, more);
      expect(again).toMatch(/^Published, and live now/);
      expect(again).not.toContain('Anyone');
    }
    expect(await mine(ada)).toMatchObject([{ id, notes: 'in ~/apps/cake' }]);
    await publish(ada, { app_id: id, name: 'cakes-of-ada' });
    expect(await mine(ada)).toMatchObject([{ id, url: 'https://cakes-of-ada.snny.ai/' }]);

    expect(await publish(bo, { name: 'cakes-of-ada' })).toMatch(/^ERROR.*taken/);
    expect(await publish(bo, { app_id: id, name: 'bo-app' })).toMatch(/^ERROR: no app/);
    expect(await appWriteStep({ id, remove: true }, as(bo))).toMatch(/^ERROR/);
    expect(await appWriteStep({ id, name: 'Cakes' }, as(ada))).toMatch(/^Updated/);

    // Not off the list while it is still up.
    await stopBoxes();
    expect(await appWriteStep({ id, remove: true }, as(ada))).toMatch(/^ERROR: it is still up/);
    expect(await mine(ada)).toHaveLength(1);
    await startBoxes();
    expect(await appWriteStep({ id, remove: true }, as(ada))).toMatch(/^Taken down/);
    expect(await execAppList({ db: t.db }, ada, {})).toBe('(no apps yet)');
    expect(boxes.site('cakes-of-ada')).toBeNull();
  });

  it('can’t be listed by a member at an address of their choosing', async () => {
    const fake = { name: 'Bank', url: 'https://bank.example' };
    expect(await appWriteStep(fake, as(ada))).toMatch(/^ERROR/);
    const id = idOf(await publish(ada));
    expect(await appWriteStep({ id, url: fake.url }, as(ada))).toMatch(/^ERROR/);
    expect(await mine(ada)).toMatchObject([{ url: 'https://cake-club.snny.ai/' }]);
    await appWriteStep({ id, remove: true }, as(ada));
  });

  it('can come off the list after an owner took them down', async () => {
    const id = idOf(await publish(ada));
    const [app] = await mine(ada);
    await createBoxesClient(config.runtimeDir).takeDown({ account: ada.id, appId: app!.boxId! });
    expect(await appWriteStep({ id, remove: true }, as(ada))).toMatch(/^Taken down/);
  });
});

it('deleting a member deletes their sandbox and apps, later if it can’t be done now', async () => {
  await bashStep({ command: 'x' }, as(bo));
  await appPublishStep({ name: 'bo-app', dir: '~/site' }, as(bo));
  await bashStep({ command: 'x' }, as(ada));
  await stopBoxes();
  const deps = {
    db: t.db,
    config,
    gateway: new FakeGateway(),
    fileSchedules: new FileScheduleRegistry(config),
    history: { erase: () => Promise.resolve(0) },
  } as unknown as EraseDeps;
  expect(await deleteAccount(deps, bo.id)).toBe(true);
  await finishErasures(deps, 0);
  const left = async () => (await t.db.query.accounts.findMany()).map((a) => a.id);
  expect(await left()).toContain(bo.id);
  await startBoxes();
  await finishErasures(deps, 0);
  expect(await left()).not.toContain(bo.id);
  expect([...host.disks.keys()]).toEqual([workshopBox(ada.id)]);
});
