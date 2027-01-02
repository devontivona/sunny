import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { eq } from 'drizzle-orm';
import { mockEvent } from 'nitro/h3';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import handler from '../server/routes/mobile/api/[...].js';
import {
  accountOf,
  accountsOf,
  adoptThreads,
  appThreadId,
  claimThread,
  configFor,
  initAccounts,
  NoAccountError,
  refreshAccounts,
  scopeOf,
  signUp,
  type Account,
  type Scope,
} from '../src/accounts/index.js';
import { promptInputs, assembleTurnInstructions } from '../src/agent/instructions.js';
import { execAppList, execAppWrite } from '../src/agent/tools/apps.js';
import {
  execMemoryWrite,
  execReadTopic,
  execRecall,
  execRecallExpand,
} from '../src/agent/tools/memory.js';
import { execTaskList, execTaskWrite } from '../src/agent/tools/tasks.js';
import { AppGateway } from '../src/app-channel/gateway.js';
import { newMediaPath } from '../src/app-channel/media.js';
import { ownMediaPath, recordMedia, sendableMedia } from '../src/app-channel/ownership.js';
import { appPersonOf } from '../src/app-channel/people.js';
import { createApp, getApp } from '../src/apps/index.js';
import { advance, compact, digest } from '../src/cli/dream.js';
import type { SunnyConfig } from '../src/config/index.js';
import { listCredentials, registerCredential } from '../src/credentials/index.js';
import { signSession } from '../src/dashboard/auth/session.js';
import { accounts, appDevices, schedules, threadCompactions } from '../src/db/schema.js';
import { cancelCallback, checkCallback, mintCallback } from '../src/gateway/callbacks.js';
import { ConversationStore } from '../src/gateway/store.js';
import { listMcpServers, registerMcpServer } from '../src/mcp/registry.js';
import { memoryPaths, sortedMarker } from '../src/memory/index.js';
import {
  assignScheduleAccounts,
  createSchedule,
  deleteSchedule,
  FileScheduleRegistry,
  listSchedules,
  scheduledJobInput,
  standingSchedulesDir,
} from '../src/scheduler/index.js';
import { createTask, getTask } from '../src/tasks/index.js';
import { createTestDb, type TestDb } from './db.js';
import { makeChannelEvent, makeConfig } from './factories.js';

/**
 * What the accounts contract calls private (openspec/changes/friends-and-families/design.md), one
 * test each: everyone has one of everything, holding a word only theirs holds, and every other
 * account tries to get at it. Two owners and two members, so each pair covers owner and owner,
 * owner and member, and member and member.
 */

const SECRET = 'test-session-secret';
const RUNTIME_KEY = Symbol.for('sunny.runtime');
const KATE = '+15550000002';
const PEOPLE = ['Devon', 'Kate', 'Ada', 'Bo'];
const PAIRS = PEOPLE.flatMap((a) => PEOPLE.filter((b) => b !== a).map((b) => [b, a] as const));
/** A word that appears only in this person's things. */
const word = (name: string) => `${name.toLowerCase()}quartz`;

interface Things {
  account: Account;
  scope: Scope;
  threads: string[];
  messageId: string;
  taskId: string;
  appId: string;
  scheduleId: string;
  standingId: string;
  mediaId: string;
  mediaPath: string;
  callback: string;
  bearer: string;
}

let t: TestDb;
let config: SunnyConfig;
let store: ConversationStore;
let files: FileScheduleRegistry;
const all = {} as Record<string, Things>;
const push = vi.fn(async (_tokens: string[], _body: string): Promise<string[]> => []);

beforeAll(async () => {
  vi.stubEnv('DASHBOARD_SESSION_SECRET', SECRET);
  vi.stubEnv('SHORT_LINK_BASE_URL', 'https://example.test');
  t = await createTestDb();
  config = makeConfig({
    owner: { name: 'Devon', identities: ['+15550000001'] },
    family: [{ name: 'Kate', identities: [KATE] }],
    timezone: 'America/New_York',
  });
  await initAccounts(t.db, config);
  await signUp(t.db, config, { identity: '+15550000003', name: 'Ada', timezone: 'Asia/Tokyo' });
  await signUp(t.db, config, { identity: '+15550000004', name: 'Bo', timezone: 'Europe/Paris' });
  // Owners' files are sorted, as they will be once Devon approves the list.
  mkdirSync(dirname(sortedMarker(config.runtimeDir)), { recursive: true });
  writeFileSync(sortedMarker(config.runtimeDir), '{}');
  store = new ConversationStore(t.db, 30);
  files = new FileScheduleRegistry(config);
  const app = new AppGateway({ config, store, db: t.db, push });
  app.onInbound(async () => {});
  (globalThis as Record<symbol, unknown>)[RUNTIME_KEY] = Promise.resolve({
    db: t.db,
    config,
    store,
    gateway: { driverFor: () => app },
    fileSchedules: files,
  });
  for (const account of accountsOf(config).all()) await seed(account, app);
});
afterAll(async () => {
  delete (globalThis as Record<symbol, unknown>)[RUNTIME_KEY];
  vi.unstubAllEnvs();
  await t.teardown();
});
afterEach(() => push.mockClear());

async function seed(account: Account, app: AppGateway): Promise<void> {
  const name = account.name!;
  const w = word(name);
  const scope: Scope = { kind: 'account', account };
  const person = appPersonOf(account);
  const messageId = `msg-${name}-0001`;
  await promptInputs(t.db, config, scope); // gives them their files
  for (const file of ['USER', ...(account.role === 'member' ? ['SUNNY'] : []), `topic:${w}-topic`])
    await execMemoryWrite(config, scope, { file, action: 'add', content: `- ${w} ${file}` });

  const mediaPath = newMediaPath(config.runtimeDir, 'image/png');
  writeFileSync(mediaPath, w);
  const mediaId = mediaPath.split('/').pop()!;
  await recordMedia(t.db, account.id, mediaId);
  await app.receive(person, { id: messageId, text: `${w} in the app`, media: [] });
  const threads = [person.threadId];
  if (account.role === 'owner') {
    const text = `sendblue:test:${name}`;
    await claimThread(t.db, text, account.id);
    await store.appendInbound(
      makeChannelEvent({ threadId: text, messageId: `text-${name}`, text: `${w} by text` }),
    );
    threads.push(text);
  }
  await t.db.insert(threadCompactions).values({
    threadId: person.threadId,
    boundaryCreatedAt: new Date(0),
    boundaryMessageId: 'none',
    summary: `${w} summary`,
  });

  const task = await createTask(t.db, account.id, { title: `${w} task`, status: 'in_progress' });
  const shelf = await createApp(t.db, account.id, { name: `${w} app`, url: `https://${w}.test/` });
  const row = await createSchedule(t.db, {
    kind: 'once',
    spec: '2099-01-01T00:00:00.000Z',
    prompt: `${w} reminder`,
    threadId: person.threadId,
    accountId: account.id,
    timezone: account.timezone,
  });
  const standing = await files.createStanding({
    accountId: account.id,
    name: 'daily', // the same name for everyone
    cron: '0 8 * * *',
    prompt: `${w} daily`,
  });
  const [device] = await t.db
    .insert(appDevices)
    .values({ identity: account.id, pushToken: `push-${name}`, lastSeenAt: new Date() })
    .returning();
  const own = configFor(config, account).runtimeDir;
  await registerCredential(own, w, `op://vault/${w}/password`);
  await registerMcpServer(own, w, { url: `https://${w}.test/mcp`, enabled: true });
  all[name] = {
    account,
    scope,
    threads,
    messageId,
    taskId: task.id,
    appId: shelf!.id,
    scheduleId: row.id,
    standingId: standing.id,
    mediaId,
    mediaPath,
    callback: (await mintCallback(t.db, { threadId: person.threadId, label: w })).token,
    bearer: `Bearer ${signSession(device!.id, `${SECRET}:app`)}`,
  };
}

async function call(who: string, method: string, path: string, body?: unknown) {
  const reply = await (handler as unknown as (e: unknown) => Promise<unknown>)(
    mockEvent(`http://localhost/mobile/api/${path}`, {
      method,
      headers: { authorization: all[who]?.bearer ?? who, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
  return reply instanceof Response
    ? { status: reply.status, text: await reply.text() }
    : { status: 200, text: JSON.stringify(reply) };
}

describe.each(PAIRS)('%s cannot reach what is %s’s:', (reader, owner) => {
  const me = () => all[reader]!;
  const them = () => all[owner]!;
  /** They get their own, and nothing of the other's. */
  const onlyMine = (text: string) => {
    expect(text).toContain(word(reader));
    expect(text).not.toContain(word(owner));
  };
  const nothing = (text: string) => expect(text).not.toContain(`${word(owner)} `);

  it('chats, by searching or by id', async () => {
    onlyMine(await execRecall(store, config, me().scope, word(reader)));
    expect(await execRecall(store, config, me().scope, word(owner))).toMatch(/^\(no past messages/);
    for (const id of [them().messageId, `text-${owner}`])
      expect(await execRecallExpand(store, config, me().scope, id)).toMatch(/^\(no stored message/);
    expect(await execRecallExpand(store, config, me().scope, me().messageId)).toContain(
      word(reader),
    );
    onlyMine((await call(reader, 'GET', 'messages')).text);
  });

  it('compaction and dreams', async () => {
    onlyMine(await digest(t.db, config, me().account, new Date(Date.now() + 86_400_000)));
    for (const threadId of them().threads) {
      const args = { threadId, boundaryMessageId: them().messageId, summary: 'taken over' };
      await expect(compact(t.db, config, me().account, args)).rejects.toThrow();
      await expect(
        advance(t.db, me().account, { threadId, messageId: them().messageId }),
      ).rejects.toThrow();
    }
  });

  it('profile, index, operating notes and topics', async () => {
    const prompt = JSON.stringify(
      assembleTurnInstructions(config, await promptInputs(t.db, config, me().scope)),
    );
    onlyMine(prompt);
    const mine = memoryPaths(config, me().scope);
    const theirs = memoryPaths(config, them().scope);
    for (const key of ['USER', 'INDEX', 'topicsDir'] as const)
      expect(mine[key]).not.toBe(theirs[key]);
    if (me().account.role !== them().account.role || me().account.role === 'member')
      expect(mine.SUNNY).not.toBe(theirs.SUNNY);
    const slug = `${word(owner)}-topic`;
    const dir = theirs.topicsDir.split('/').at(-2);
    for (const name of [slug, `topic:${slug}`, `owners:${slug}`, `../../${dir}/topics/${slug}`])
      nothing(execReadTopic(config, me().scope, name));
    for (const file of [`people:${them().account.identities[0]}`, `../${dir}/USER`])
      expect(
        await execMemoryWrite(config, me().scope, { file, action: 'add', content: 'x' }),
      ).toMatch(/^ERROR/);
  });

  it('tasks', async () => {
    onlyMine(await execTaskList({ db: t.db }, me().account, {}));
    const id = them().taskId;
    nothing(await execTaskList({ db: t.db }, me().account, { id }));
    expect(
      await execTaskWrite({ db: t.db, gateway: null }, me().account, false, { id, title: 'mine' }),
    ).toMatch(/^ERROR/);
    onlyMine((await call(reader, 'GET', 'tasks')).text);
    expect((await call(reader, 'POST', 'tasks', { title: `${word(reader)} new` })).status).toBe(
      200,
    );
    expect((await call(reader, 'POST', `tasks/${id}`, { title: 'mine' })).status).toBe(404);
    expect((await call(reader, 'POST', `tasks/${id}/act`, { action: 'finish' })).status).toBe(404);
    // A phone picks the id of a new task. Picking one that is taken shows nothing of it.
    const clash = await call(reader, 'POST', 'tasks', { id, title: 'mine' });
    expect(clash.status).toBe(500);
    nothing(clash.text);
    expect(await getTask(t.db, them().account.id, id)).toMatchObject({
      title: `${word(owner)} task`,
      status: 'in_progress',
    });
  });

  it('apps', async () => {
    onlyMine(await execAppList({ db: t.db }, me().account, {}));
    onlyMine((await call(reader, 'GET', 'apps')).text);
    const id = them().appId;
    nothing(await execAppList({ db: t.db }, me().account, { id }));
    for (const change of [{ name: 'mine' }, { remove: true }])
      expect(await execAppWrite({ db: t.db }, me().account, { id, ...change })).toMatch(/^ERROR/);
    expect(await getApp(t.db, them().account.id, id)).toMatchObject({ name: `${word(owner)} app` });
  });

  it('schedules', async () => {
    const mine = [...files.list(me().account.id), ...(await listSchedules(t.db, me().account.id))];
    onlyMine(JSON.stringify(mine));
    expect(await deleteSchedule(t.db, me().account.id, them().scheduleId)).toBe(false);
    expect(await files.deleteStanding(me().account.id, them().standingId)).toBeNull();
    expect(JSON.stringify(files.list(them().account.id))).toContain(`${word(owner)} daily`);
  });

  it('photos and videos: to open, attach or send', async () => {
    const { mediaId, mediaPath } = them();
    expect(await ownMediaPath(t.db, config, me().account.id, mediaId)).toBeNull();
    expect((await call(reader, 'GET', `media/${mediaId}`)).status).toBe(404);
    expect((await call(owner, 'GET', `media/${mediaId}`)).text).toBe(word(owner));
    const media = [{ id: mediaId, name: 'x.png', width: 1, height: 1 }];
    const attached = await call(reader, 'POST', 'messages', {
      id: 'attach-0001',
      text: 'x',
      media,
    });
    expect(attached.status).toBe(400);
    const send = (what: string) => sendableMedia(t.db, config, me().account, what);
    if (me().account.role === 'member') {
      for (const what of [mediaId, `media:${mediaId}`, mediaPath, `file://${mediaPath}`])
        await expect(send(what)).rejects.toThrow(
          /not one of their photos|Sandboxes are not running/,
        );
      expect(await send(me().mediaId)).toBe(me().mediaPath);
    } else {
      // Owners' runs can read this host. What they can't do is name another's by its id.
      expect(await send(`media:${mediaId}`)).not.toBe(mediaPath);
    }
  });

  it('notifications', async () => {
    const runtime = (await (globalThis as Record<symbol, unknown>)[RUNTIME_KEY]) as {
      gateway: { driverFor(): AppGateway };
    };
    await runtime.gateway.driverFor().send(appThreadId(them().account.id), { text: 'psst' });
    await vi.waitFor(() => expect(push).toHaveBeenCalled());
    expect(push.mock.calls.flatMap(([tokens]) => tokens)).toEqual([`push-${owner}`]);
  });

  it('OAuth callbacks, credentials and MCP servers', async () => {
    expect(await checkCallback(t.db, me().account.id, them().callback)).toMatchObject({
      status: 'unknown',
    });
    expect(await cancelCallback(t.db, me().account.id, them().callback)).toBe(false);
    expect((await checkCallback(t.db, them().account.id, them().callback)).status).toBe('pending');
    if (me().account.role === 'owner' && them().account.role === 'owner') return; // one set
    const own = configFor(config, me().account).runtimeDir;
    onlyMine(JSON.stringify([listCredentials(own), listMcpServers(own)]));
  });

  it('conversations already claimed', async () => {
    for (const threadId of them().threads) {
      expect(await claimThread(t.db, threadId, me().account.id)).toBe(false);
      expect((await accountOf({ db: t.db, config }, { threadId })).id).toBe(them().account.id);
    }
  });
});

describe('time zones', () => {
  it('are each person’s own', () => {
    expect(PEOPLE.map((p) => all[p]!.account.timezone)).toEqual([
      'America/New_York',
      'America/New_York',
      'Asia/Tokyo',
      'Europe/Paris',
    ]);
    const daily = (p: string) =>
      files.list(all[p]!.account.id).find((s) => s.label === 'daily')!.timezone;
    expect([daily('Ada'), daily('Bo')]).toEqual(['Asia/Tokyo', 'Europe/Paris']);
  });
});

describe('what owners share', () => {
  it('is every credential and MCP server, in the files they have always been in', () => {
    for (const who of ['Devon', 'Kate']) {
      const own = configFor(config, all[who]!.account);
      expect(own.runtimeDir).toBe(config.runtimeDir);
      const seen = JSON.stringify([
        listCredentials(own.runtimeDir),
        listMcpServers(own.runtimeDir),
      ]);
      for (const owner of ['Devon', 'Kate']) expect(seen).toContain(word(owner));
      for (const member of ['Ada', 'Bo']) expect(seen).not.toContain(word(member));
    }
  });

  const write = (who: string, file: string) =>
    execMemoryWrite(config, all[who]!.scope, {
      file,
      action: 'add',
      content: 'The modem reboots',
    });
  const read = (who: string, name: string) => execReadTopic(config, all[who]!.scope, name);
  const prompt = async (who: string) =>
    JSON.stringify(
      assembleTurnInstructions(config, await promptInputs(t.db, config, all[who]!.scope)),
    );

  it('is theirs to read and write, and listed for both', async () => {
    expect(await write('Kate', 'owners:modem')).toMatch(/^ok/);
    for (const who of ['Devon', 'Kate']) {
      expect(read(who, 'owners:modem')).toContain('reboots');
      expect(read(who, 'modem')).toContain('reboots');
      expect(await prompt(who)).toContain('modem');
    }
  });

  it('is nothing to a member', async () => {
    expect(await write('Ada', 'owners:modem')).toMatch(/^ERROR/);
    expect(await write('Ada', 'owners:INDEX')).toMatch(/^ERROR/);
    for (const name of ['owners:modem', 'modem', '../../owners/topics/modem'])
      expect(read('Ada', name)).not.toContain('reboots');
    expect(await prompt('Ada')).not.toContain('modem');
  });
});

describe('a member’s prompt', () => {
  it('names no host path, skill or other person', async () => {
    const text = JSON.stringify(
      assembleTurnInstructions(config, await promptInputs(t.db, config, all.Ada!.scope)),
    );
    expect(text).not.toContain(config.runtimeDir);
    expect(text).not.toMatch(/~\/\.sunny|SUNNY_REPO|skill:|Devon|Kate|Bo\b/);
  });
});

describe('without an account there is nothing', () => {
  const rt = () => ({ db: t.db, config, fileSchedules: files });
  const refused = (ref: Parameters<typeof scopeOf>[1]) =>
    expect(scopeOf(rt(), ref)).rejects.toThrow(NoAccountError);

  it('a run that names nobody, or nobody here', async () => {
    await refused(undefined);
    await refused({});
    await refused({ accountId: 'acc_gone' });
    await refused({ threadId: 'sendblue:test:stranger' });
    await refused({ threadId: appThreadId('acc_gone') });
    await refused({ threadId: 'subagent:orphan' });
    await refused({ scheduleId: '00000000-0000-4000-8000-000000000000' });
  });

  it('a stranger in a private chat, or anyone but owners in a group', async () => {
    const stranger = 'sendblue:test:unknown';
    await store.appendInbound(
      makeChannelEvent({ threadId: stranger, senderId: '+15559999999', isOwner: false }),
    );
    await adoptThreads(t.db, config);
    await refused({ threadId: stranger });

    const group = 'sendblue:test:g:mixed';
    await claimThread(t.db, group, 'owner');
    expect(await scopeOf(rt(), { threadId: group })).toEqual({
      kind: 'group',
      threadId: group,
      accountIds: ['owner'],
    });
    await expect(accountOf(rt(), { threadId: group })).rejects.toThrow(NoAccountError);
    await claimThread(t.db, group, all.Ada!.account.id);
    await refused({ threadId: group });
  });

  it('a schedule that does not say whose it is', async () => {
    const [row] = await t.db
      .insert(schedules)
      .values({ kind: 'once', spec: 'x', prompt: 'p', threadId: 'x', timezone: 'UTC' })
      .returning();
    expect(() => scheduledJobInput(config, row!, 'run')).toThrow(NoAccountError);
    await refused({ scheduleId: row!.id });
    await t.db.delete(schedules).where(eq(schedules.id, row!.id));

    writeFileSync(
      join(standingSchedulesDir(config.runtimeDir), 'nobodys.md'),
      '---\ncron: "0 8 * * *"\n---\nHello.\n',
    );
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const loaded = FileScheduleRegistry.load(config);
    logged.mockRestore();
    expect(loaded.list().map((s) => s.label)).not.toContain('nobodys');
  });

  it('a phone signed in as someone who is gone', async () => {
    expect((await call('Bearer nope', 'GET', 'messages')).status).toBe(401);
    const { account } = await signUp(t.db, config, { identity: '+15550000005', name: 'Cy' });
    const [device] = await t.db.insert(appDevices).values({ identity: account.id }).returning();
    const bearer = `Bearer ${signSession(device!.id, `${SECRET}:app`)}`;
    expect((await call(bearer, 'GET', 'messages')).status).toBe(200);
    await t.db.update(accounts).set({ deletedAt: new Date() }).where(eq(accounts.id, account.id));
    await refreshAccounts(t.db, config);
    expect((await call(bearer, 'GET', 'messages')).status).toBe(401);
    await refused({ accountId: account.id });
  });
});

describe('the cutover', () => {
  it('names an owner for every schedule that runs today, once', async () => {
    const before = makeConfig({
      owner: { name: 'Devon', identities: ['+15550000001'] },
      family: [{ name: 'Kate', identities: [KATE] }],
    });
    await initAccounts(t.db, before);
    await refreshAccounts(t.db, before);
    const dir = standingSchedulesDir(before.runtimeDir);
    mkdirSync(dir, { recursive: true });
    const file = (name: string, audience: string) =>
      writeFileSync(join(dir, `${name}.md`), `---\ncron: "0 8 * * *"\n${audience}---\nGo.\n`);
    file('unsaid', '');
    file('silent', 'audience: nobody\n');
    file('hers', 'audience: person:Kate\n');
    const old = { kind: 'once', spec: 'x', prompt: 'p', timezone: 'UTC' };
    const rows = await t.db
      .insert(schedules)
      .values([
        { ...old, threadId: all.Kate!.threads[1]! },
        { ...old, threadId: 'loopback:gone' },
        { ...old, threadId: 'loopback:gone', audience: 'person:Kate' },
      ])
      .returning();

    await assignScheduleAccounts(t.db, before);
    const whose = Object.fromEntries(
      FileScheduleRegistry.load(before)
        .list()
        .filter((s) => s.fileClass === 'standing')
        .map((s) => [s.label, s.accountId]),
    );
    expect(whose).toEqual({ unsaid: 'owner', silent: 'owner', hers: KATE });
    const found = await t.db.select().from(schedules);
    expect(rows.map((r) => found.find((f) => f.id === r.id)?.accountId)).toEqual([
      KATE,
      'owner',
      KATE,
    ]);

    // Afterwards nobody is guessed.
    file('later', '');
    await assignScheduleAccounts(t.db, before);
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const labels = FileScheduleRegistry.load(before)
      .list()
      .map((s) => s.label);
    logged.mockRestore();
    expect(labels).not.toContain('later');
  });
});
