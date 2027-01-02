import { registerMcpServer } from '../src/mcp/registry.js';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { eq, getTableName, is, sql } from 'drizzle-orm';
import { PgTable } from 'drizzle-orm/pg-core';
import { mockEvent } from 'nitro/h3';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import handler from '../server/routes/mobile/api/[...].js';
import { deleteAccount, finishErasures, type EraseDeps } from '../src/accounts/erase.js';
import {
  accountsOf,
  initAccounts,
  signUp,
  updateAccount,
  type Account,
} from '../src/accounts/index.js';
import { createApp } from '../src/apps/index.js';
import { AppGateway } from '../src/app-channel/gateway.js';
import type { AppEvent } from '../src/app-channel/live.js';
import { appMediaPath, newMediaPath, posterPath } from '../src/app-channel/media.js';
import { recordMedia } from '../src/app-channel/ownership.js';
import { appPersonOf } from '../src/app-channel/people.js';
import { signSession } from '../src/dashboard/auth/session.js';
import type { Db } from '../src/db/client.js';
import * as schema from '../src/db/schema.js';
import { passMessage } from '../src/families/relay.js';
import { attachmentRefsOf, videoSheetPath } from '../src/gateway/media.js';
import { ConversationStore } from '../src/gateway/store.js';
import {
  applyFamilyWrite,
  applyMemoryWrite,
  familyMemoryDir,
  initMemory,
  readFamilyTopic,
} from '../src/memory/index.js';
import type { Runtime } from '../src/runtime.js';
import { createSchedule, fileScheduleId, FileScheduleRegistry } from '../src/scheduler/index.js';
import { buildSpendReport } from '../src/spend/report.js';
import { createTask } from '../src/tasks/index.js';
import type { RunInput } from '../src/workflow/history.js';
import { createTestDb, type TestDb } from './db.js';
import { makeConfig } from './factories.js';

/**
 * Deleting an account. Everyone is given one of everything, each holding a word only theirs holds;
 * afterwards that word, their id and their number must be nowhere, and everyone else's rows and
 * files must be byte for byte what they were.
 */

const SECRET = 'test-session-secret';
const RUNTIME_KEY = Symbol.for('sunny.runtime');
const KATE = '+15550000002';
const BO = '+15550000004';

let t: TestDb;
let config: ReturnType<typeof makeConfig>;
let store: ConversationStore;
let files: FileScheduleRegistry;
let app: AppGateway;
let runs: { input: RunInput }[];
let deps: EraseDeps;
let n = 0;

beforeAll(async () => {
  vi.stubEnv('DASHBOARD_SESSION_SECRET', SECRET);
  t = await createTestDb();
  config = makeConfig({
    owner: { name: 'Devon', identities: ['+15550000001'] },
    family: [{ name: 'Kate', identities: [KATE] }],
  });
  await initAccounts(t.db, config);
  await initMemory(config);
  store = new ConversationStore(t.db, 30);
  files = FileScheduleRegistry.load(config);
  app = new AppGateway({ config, store, db: t.db, push: async () => [] });
  app.onInbound(async () => {});
  runs = [];
  deps = {
    db: t.db,
    config,
    gateway: { driverFor: () => app } as unknown as EraseDeps['gateway'],
    fileSchedules: files,
    history: {
      erase: async (matches) => {
        runs = runs.filter((r) => !matches(r.input));
        return 0;
      },
    },
  };
  (globalThis as Record<symbol, unknown>)[RUNTIME_KEY] = Promise.resolve({ ...deps, store });
  const bo = (await signUp(t.db, config, { identity: BO, name: 'Bo' })).account;
  for (const who of [
    ...accountsOf(config)
      .all()
      .filter((a) => a.role === 'owner'),
    bo,
  ])
    await furnish(who, `${who.name!.toLowerCase()}quartz`);
});
afterAll(async () => {
  delete (globalThis as Record<symbol, unknown>)[RUNTIME_KEY];
  vi.unstubAllEnvs();
  await t.teardown();
});

interface Person {
  account: Account;
  phone: string;
  word: string;
  bearer: string;
}
let ada: Person;
beforeEach(async () => {
  n += 1;
  const phone = `+1555100${String(n).padStart(4, '0')}`;
  const word = `ada${n}quartz`;
  const { account } = await signUp(t.db, config, { identity: phone, name: `${word} name` });
  ada = { account, phone, word, bearer: await furnish(account, word) };
});

/** One of everything Sunny can keep about someone. */
async function furnish(account: Account, word: string): Promise<string> {
  const { db } = t;
  const person = appPersonOf(account);
  const { threadId } = person;
  const scope = { kind: 'account', account } as const;
  const phone = account.identities[0]!;
  const media = newMediaPath(config.runtimeDir, 'image/png');
  for (const file of [media, posterPath(media), videoSheetPath(media)]) writeFileSync(file, word);
  const mediaId = media.split('/').pop()!;
  await recordMedia(db, account.id, mediaId);
  // Something Sunny sent is theirs by being in their conversation, without an upload record.
  const sent = newMediaPath(config.runtimeDir, 'image/png');
  writeFileSync(sent, word);
  await app.arrive(person);
  await app.receive(person, { id: `msg-${word}`, text: `${word} said`, media: [] });
  await db.insert(schema.appMessages).values({
    id: `sent-${word}`,
    threadId,
    role: 'assistant',
    text: `${word} heard`,
    media: [{ id: sent.split('/').pop()! }],
  });
  await store.appendOutbound(threadId, `out-${word}`, `${word} heard`, 'app');
  await db.insert(schema.threadCompactions).values({
    threadId,
    boundaryCreatedAt: new Date(0),
    boundaryMessageId: 'none',
    summary: `${word} summary`,
  });
  await db.insert(schema.dreamState).values({
    id: account.id,
    coveredThroughCreatedAt: new Date(),
    coveredThroughMessageId: 'none',
  });
  for (const file of ['USER', 'topic:secrets'])
    await applyMemoryWrite(config, scope, { file, action: 'add', content: `- ${word}` });
  const own = join(config.runtimeDir, 'accounts', `x-${word}`);
  if (account.role === 'member') {
    const dir = join(config.runtimeDir, 'accounts', account.id.replace('_', '-'));
    mkdirSync(join(dir, 'mcp-oauth'), { recursive: true });
    writeFileSync(join(dir, 'mcp-oauth', 'notes.json'), word);
    await registerMcpServer(dir, word, { url: `https://${word}.test/mcp` });
  } else {
    mkdirSync(own, { recursive: true });
    writeFileSync(join(own, 'mcp.json'), word);
  }

  const task = await createTask(db, account.id, { title: `${word} task`, status: 'in_progress' });
  const shelf = await createApp(db, account.id, { name: word, url: `https://${word}.test/` });
  const reminder = await createSchedule(db, {
    kind: 'once',
    spec: '2099-01-01T00:00:00.000Z',
    prompt: word,
    threadId,
    accountId: account.id,
    timezone: 'UTC',
  });
  const standing = await files.createStanding({
    accountId: account.id,
    name: 'daily',
    cron: '0 8 * * *',
    prompt: word,
  });
  await db.insert(schema.scheduleRuns).values([
    { scheduleId: reminder.id, status: 'completed', output: word },
    { scheduleId: standing.id, status: 'running', output: word },
    // A per-account builtin, and a schedule that was deleted long ago.
    {
      scheduleId: fileScheduleId('builtin', `dreaming:${account.id}`),
      status: 'completed',
      output: word,
    },
    {
      scheduleId: crypto.randomUUID(),
      status: 'completed',
      output: word,
      input: { accountId: account.id, prompt: word },
    },
  ]);
  const child = `subagent:${word}`;
  await db.insert(schema.subagentLinks).values({
    parentThreadId: threadId,
    childThreadId: child,
    task: word,
  });
  await store.appendOutbound(child, `child-${word}`, word, 'app');
  await db.insert(schema.callbackEndpoints).values({
    token: `token-${word}`,
    threadId,
    label: word,
    ttlExpiresAt: new Date(),
  });
  await db.insert(schema.accessRequests).values([
    { secret: word, appIdentity: phone, expiresAt: new Date() },
    { secret: word, appIdentity: account.id, expiresAt: new Date() },
  ]);
  await store.registerOutboundDelivery(`handle-${word}`, threadId, word);
  await store.recordOutboundStatusEvent(`handle-${word}`, 'SENT', null, null);

  // One family with Bo in it, and one of their own.
  const everyone = ['owner', accountsOf(config).byIdentity(BO)!.id];
  const shared = `fam_${crypto.randomUUID()}`; // outlives them, so it must not hold their word
  const alone = `fam_${word}`;
  await db.insert(schema.families).values([
    { id: shared, name: 'Shared family', createdBy: account.id },
    { id: alone, name: word, createdBy: account.id },
  ]);
  await db.insert(schema.familyMembers).values([
    ...[...new Set([...everyone, account.id])].map((accountId) => ({
      familyId: shared,
      accountId,
    })),
    { familyId: alone, accountId: account.id },
  ]);
  await db.insert(schema.familyInvites).values([
    { familyId: 'fam_home', phone, invitedBy: 'owner' },
    { familyId: shared, phone: `+1999${n}`, invitedBy: account.id },
  ]);
  const shares = shelf ? [{ appId: shelf.id, familyId: shared, sharedBy: account.id }] : [];
  await db.insert(schema.appShares).values(shares);
  mkdirSync(familyMemoryDir(config.runtimeDir, alone), { recursive: true });
  writeFileSync(join(familyMemoryDir(config.runtimeDir, alone), 'INDEX.md'), word);

  await db.insert(schema.modelCalls).values(
    [
      { kind: 'chat', threadId },
      { kind: 'scheduled', person: account.id, taskId: reminder.id, label: word },
      { kind: 'subagent', threadId, label: word, costUsd: null },
    ].map((call, i) => ({
      at: new Date(),
      costUsd: 0.25,
      model: 'm',
      feature: 'f',
      generationId: `gen-${i}`,
      ...call,
    })),
  );
  runs.push(
    { input: { threadId } },
    { input: { accountId: account.id, prompt: word } },
    { input: { childThreadId: child, parentThreadId: threadId } },
  );
  const [device] = await db
    .insert(schema.appDevices)
    .values([
      { identity: account.id, pushToken: word, deviceHint: word },
      { identity: phone, pushToken: word },
    ])
    .returning();
  void task;
  return `Bearer ${signSession(device!.id, `${SECRET}:app`)}`;
}

const tables = Object.values(schema as Record<string, unknown>).filter((v) => is(v, PgTable));
/** Every row of every table, as text. */
async function rows(): Promise<string[]> {
  const all: string[] = [];
  for (const table of tables) {
    const name = getTableName(table as PgTable);
    const found = await t.db.execute(
      sql`select row_to_json(x)::text as row from ${sql.identifier(name)} x`,
    );
    for (const r of found.rows) all.push(`${name} ${String(r.row)}`);
  }
  return all.sort();
}
/** Every file but git's own, with what is in it. */
function disk(dir = config.runtimeDir): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .flatMap((e) => {
      const path = join(dir, e.name);
      if (e.name === '.git') return [];
      return e.isDirectory() ? disk(path) : [`${path} ${readFileSync(path, 'utf8')}`];
    })
    .sort();
}
const everything = async () => [
  ...(await rows()),
  ...disk(),
  ...runs.map((r) => `run ${JSON.stringify(r.input)}`),
];
const marks = (p: Person) => [
  p.word,
  p.account.id,
  p.account.id.replace('_', '-'),
  p.phone,
  appPersonOf(p.account).threadId,
];
const naming = (all: string[], p: Person) => all.filter((x) => marks(p).some((m) => x.includes(m)));

async function call(bearer: string, method: string, path: string) {
  const reply = await (handler as unknown as (e: unknown) => Promise<unknown>)(
    mockEvent(`http://localhost/mobile/api/${path}`, {
      method,
      headers: { authorization: bearer, 'content-type': 'application/json' },
    }),
  );
  return reply instanceof Response ? reply.status : 200;
}

describe('deleting an account', () => {
  it('leaves nothing of theirs, and everything of everyone else’s', async () => {
    const before = await everything();
    const theirs = naming(before, ada);
    // The test means something only if each of these holds something of theirs.
    const kinds = new Set(theirs.map((x) => x.split(' ')[0]!).filter((k) => !k.startsWith('/')));
    expect([...kinds].sort()).toEqual(
      [
        'access_requests',
        'account_identities',
        'accounts',
        'app_devices',
        'app_media',
        'app_messages',
        'app_shares',
        'apps',
        'callback_endpoints',
        'dream_state',
        'families',
        'family_invites',
        'family_members',
        'messages',
        'model_calls',
        'outbound_deliveries',
        'outbound_status_events',
        'run',
        'schedule_runs',
        'schedules',
        'subagent_links',
        'tasks',
        'thread_accounts',
        'thread_compactions',
      ].sort(),
    );
    const seen: AppEvent[] = [];
    const close = vi.fn();
    const { threadId } = appPersonOf(ada.account);
    await app.follow(threadId, 'other-phone', 0, (e) => seen.push(e), { close });

    expect(await call(ada.bearer, 'DELETE', 'account')).toBe(200);
    expect(close).toHaveBeenCalledOnce();
    expect(await call(ada.bearer, 'GET', 'messages')).toBe(401);
    expect(await call(ada.bearer, 'DELETE', 'account')).toBe(401);
    expect(accountsOf(config).byId(ada.account.id)).toBeNull();
    // Only the marker that there may be more to do.
    expect(naming(await everything(), ada)).toEqual([
      expect.stringMatching(/^accounts .*"name":null.*"deleted_at":"/),
    ]);

    await finishErasures(deps, 0);
    const after = await everything();
    expect(naming(after, ada)).toEqual([]);
    // What others share with them stays, without them; the calls they made keep only their price.
    const changed = after.filter((x) => !before.includes(x));
    expect(changed.map((x) => x.split(' ')[0]).sort()).toEqual(
      ['families', 'family_invites', 'model_calls', 'model_calls', 'model_calls'].sort(),
    );
    const others = before.filter((x) => !naming([x], ada).length);
    expect(others.filter((x) => !after.includes(x))).toEqual([]);
  });

  it('leaves others what they were sent or told, without saying whose it was by id or number', async () => {
    const id = ada.account.id;
    await updateAccount(t.db, config, id, { name: 'Ada' });
    const inShared = (f: { memberIds: string[] }) => f.memberIds.length > 1;
    const family = accountsOf(config).familiesOf(id).find(inShared)!;
    const [photo] = await t.db
      .select()
      .from(schema.appMedia)
      .where(eq(schema.appMedia.accountId, id));
    const png =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    writeFileSync(appMediaPath(config.runtimeDir, photo!.id)!, Buffer.from(png, 'base64'));
    const gateway = { driverFor: () => app, send: app.send.bind(app) };
    const rt = { ...deps, store, gateway } as unknown as Runtime;
    const sent = await passMessage(rt, accountsOf(config).byId(id)!, 'Bo', 'see you there', {
      image: `media:${photo!.id}`,
    });
    expect(sent).toBe('Sent to "Bo" (with image).');
    const scope = { kind: 'account', account: accountsOf(config).byId(id)! } as const;
    const note = {
      file: `family:${family.id}/trip`,
      action: 'add',
      content: 'bring rope',
    } as const;
    await applyFamilyWrite(config, scope, note, true);

    await deleteAccount(deps, id);
    await finishErasures(deps, 0);
    const after = await everything();
    for (const mark of [id, id.replace('_', '-'), ada.phone])
      expect(after.filter((x) => x.includes(mark))).toEqual([]);
    const bo = accountsOf(config).byIdentity(BO)!;
    const kept = (await store.recentWindow(appPersonOf(bo).threadId)).at(-1)!;
    expect(kept.text).toBe('From Ada:\nsee you there');
    const [file] = attachmentRefsOf(kept.payload);
    expect(existsSync(file!.path!)).toBe(true); // Bo's own copy
    const left = accountsOf(config).family(family.id)!;
    expect(left.memberIds).toContain(bo.id);
    expect(readFamilyTopic(config, { kind: 'account', account: bo }, note.file)).toContain('rope');
  });

  it('keeps what they cost, as nobody’s', async () => {
    const total = async () => (await buildSpendReport(t.db, config)).totalUsd;
    const before = await total();
    await deleteAccount(deps, ada.account.id);
    expect(await total()).toBeCloseTo(before);
    const report = await buildSpendReport(t.db, config);
    expect(JSON.stringify(report)).not.toContain(ada.word);
    expect(report.people.map((p) => p.name)).toContain('Deleted accounts');
    // Still needed to ask OpenRouter what it cost; nothing else is.
    const calls = await t.db
      .select()
      .from(schema.modelCalls)
      .where(eq(schema.modelCalls.person, '(erased)'));
    expect(calls.filter((c) => c.generationId).every((c) => c.costUsd === null)).toBe(true);
  });

  it('is for members only', async () => {
    await finishErasures(deps, 0);
    const before = await everything();
    const [device] = await t.db
      .select()
      .from(schema.appDevices)
      .where(eq(schema.appDevices.identity, KATE));
    const bearer = `Bearer ${signSession(device!.id, `${SECRET}:app`)}`;
    expect(await call(bearer, 'DELETE', 'account')).toBe(403);
    expect(await deleteAccount(deps, 'owner')).toBe(false);
    await finishErasures(deps, 0);
    expect(await everything()).toEqual(before);
  });

  it('leaves an owner who was taken out of config.json alone', async () => {
    const without = makeConfig({ ...config, family: [], runtimeDir: config.runtimeDir });
    delete without.accounts;
    await initAccounts(t.db, without);
    const before = (await rows()).filter((r) => r.includes(KATE));
    await finishErasures(deps, 0);
    expect((await rows()).filter((r) => r.includes(KATE))).toEqual(before);
    await initAccounts(t.db, config);
  });

  it('makes them brand new if they come back, even before it is finished', async () => {
    await deleteAccount({ ...deps, history: failing() }, ada.account.id);
    const again = await signUp(t.db, config, { identity: ada.phone });
    expect(again.isNew).toBe(true);
    expect(again.account).toMatchObject({ name: null, role: 'member', identities: [ada.phone] });
    expect(again.account.id).not.toBe(ada.account.id);
    const person = appPersonOf(again.account);
    await app.arrive(person);
    expect(await app.history(person.threadId, 10)).toEqual([]);
    await finishErasures(deps, 0);
    // The new account is untouched by the end of the old one.
    expect(accountsOf(config).byIdentity(ada.phone)?.id).toBe(again.account.id);
    expect(await store.hasUnansweredInbound(person.threadId)).toBe(true);
    expect(naming(await everything(), { ...ada, phone: ada.word })).toEqual([]);
    await deleteAccount(deps, again.account.id);
  });

  it('erases what a run wrote on its way out', async () => {
    await deleteAccount(deps, ada.account.id);
    const { threadId } = appPersonOf(ada.account);
    await app.send(threadId, { text: `${ada.word} late` });
    const dir = join(config.runtimeDir, 'state/memory/accounts', ada.account.id.replace('_', '-'));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'USER.md'), ada.word);
    await finishErasures(deps, 0);
    expect(naming(await everything(), ada)).toEqual([]);
    expect(existsSync(dir)).toBe(false);
  });

  const failing = () => ({
    erase: async () => {
      throw new Error('cut short');
    },
  });

  it('answers without waiting for a slow erase, which still finishes', async () => {
    let release: ((running: number) => void) | undefined;
    const slow = { erase: () => new Promise<number>((done) => (release = done)) };
    expect(await deleteAccount({ ...deps, history: slow }, ada.account.id, 50)).toBe(true);
    // Signed out already, with the erase still held up.
    expect(await call(ada.bearer, 'GET', 'messages')).toBe(401);
    expect(await call(ada.bearer, 'DELETE', 'account')).toBe(401);
    expect(naming(await everything(), ada)).not.toEqual([]);
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    release!(0);
    await vi.waitFor(async () => {
      const left = await t.db
        .select()
        .from(schema.accountIdentities)
        .where(eq(schema.accountIdentities.accountId, ada.account.id));
      expect(left).toEqual([]);
    });
    await finishErasures(deps, 0);
    expect(naming(await everything(), ada)).toEqual([]);
  });

  it('can be cut short anywhere, and finishes later', async () => {
    /** The same database, until `left` more writes have been made. */
    const cutAfter = (left: number): { db: Db; done: () => number } => {
      let made = 0;
      const db = new Proxy(t.db, {
        get(target, key) {
          const value = Reflect.get(target, key) as unknown;
          if (typeof value !== 'function') return value;
          const fn = value.bind(target) as (...a: unknown[]) => unknown;
          if (!['delete', 'update', 'transaction', 'execute'].includes(String(key))) return fn;
          return (...args: unknown[]) => {
            if (made++ >= left) throw new Error('cut short');
            return fn(...args);
          };
        },
      });
      return { db, done: () => made };
    };
    const full = cutAfter(Infinity);
    await deleteAccount({ ...deps, db: full.db }, ada.account.id);
    await finishErasures(deps, 0);
    const writes = full.done();
    expect(writes).toBeGreaterThan(15);

    for (let left = 1; left < writes; left++) {
      n += 1;
      const phone = `+1555100${String(n).padStart(4, '0')}`;
      const word = `ada${n}quartz`;
      const { account } = await signUp(t.db, config, { identity: phone, name: word });
      const person = { account, phone, word, bearer: await furnish(account, word) };
      const others = (await everything()).filter((x) => !naming([x], person).length);
      await deleteAccount({ ...deps, db: cutAfter(left).db }, account.id);
      expect(await call(person.bearer, 'GET', 'messages')).toBe(401);
      await finishErasures({ ...deps, db: cutAfter(left).db }, 0);
      await finishErasures(deps, 0);
      const after = await everything();
      expect(naming(after, person), `cut after ${left} writes`).toEqual([]);
      expect(others.filter((x) => !after.includes(x))).toEqual([]);
    }
  }, 120_000);
});
