import { mkdirSync, readdirSync, readFileSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { eq, sql } from 'drizzle-orm';
import { mockEvent } from 'nitro/h3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import agentation from '../server/routes/__agentation/[...].js';
import handler from '../server/routes/mobile/api/[...].js';
import { appThreadId, initAccounts, signUp, type Account } from '../src/accounts/index.js';
import { execMemoryWrite } from '../src/agent/tools/memory.js';
import { AppGateway } from '../src/app-channel/gateway.js';
import { newMediaPath } from '../src/app-channel/media.js';
import { recordMedia } from '../src/app-channel/ownership.js';
import type { SunnyConfig } from '../src/config/index.js';
import { signSession } from '../src/dashboard/auth/session.js';
import { AuthStore } from '../src/dashboard/auth/store.js';
import { appDevices, appMedia, appMessages } from '../src/db/schema.js';
import { ConversationStore } from '../src/gateway/store.js';
import { createTestDb, type TestDb } from './db.js';
import { makeConfig } from './factories.js';

/** One person can't fill the disk or tie up the service for everyone, even by accident. */

const SECRET = 'test-session-secret';
const RUNTIME_KEY = Symbol.for('sunny.runtime');
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

let t: TestDb;
let config: SunnyConfig;
let app: AppGateway;
let ada: Account;
let bo: Account;

beforeEach(async () => {
  vi.stubEnv('DASHBOARD_SESSION_SECRET', SECRET);
  t = await createTestDb();
  config = makeConfig({ owner: { name: 'Devon', identities: ['+15550000001'] } });
  await initAccounts(t.db, config);
  ({ account: ada } = await signUp(t.db, config, { identity: '+15550000003', name: 'Ada' }));
  ({ account: bo } = await signUp(t.db, config, { identity: '+15550000004', name: 'Bo' }));
  const store = new ConversationStore(t.db, 30);
  app = new AppGateway({ config, store, db: t.db, push: async () => [] });
  (globalThis as Record<symbol, unknown>)[RUNTIME_KEY] = Promise.resolve({
    db: t.db,
    config,
    store,
    gateway: { driverFor: () => app },
  });
});
afterEach(async () => {
  delete (globalThis as Record<symbol, unknown>)[RUNTIME_KEY];
  vi.unstubAllEnvs();
  await t.teardown();
});

const respond = (h: unknown, event: unknown) => (h as (e: unknown) => Promise<unknown>)(event);

async function call(
  identity: string | null,
  method: string,
  path: string,
  body?: string | Buffer,
  type = 'application/json',
) {
  const [device] = await t.db.insert(appDevices).values({ identity }).returning();
  const reply = await respond(
    handler,
    mockEvent(`http://localhost/mobile/api/${path}`, {
      method,
      headers: {
        authorization: `Bearer ${signSession(device!.id, `${SECRET}:app`)}`,
        'content-type': type,
      },
      ...(body === undefined ? {} : { body: body as string }),
    }),
  );
  return reply instanceof Response
    ? { status: reply.status, body: (await reply.json()) as any }
    : { status: 200, body: reply as any };
}

/** A file this big that takes no room on the test machine. */
function bigFile(bytes: number): string {
  const path = newMediaPath(config.runtimeDir, 'video/mp4');
  writeFileSync(path, '');
  truncateSync(path, bytes);
  return path.split('/').pop()!;
}

describe('a phone that does not say whose it is', () => {
  it('is signed out, not taken for the owner’s', async () => {
    expect((await call(null, 'GET', 'messages')).status).toBe(401);
    expect((await call('owner', 'GET', 'messages')).status).toBe(200);
  });

  it('was given the owner’s name by the upgrade, if it was paired before there were accounts', async () => {
    const [old] = await t.db.insert(appDevices).values({ identity: null }).returning();
    const [hers] = await t.db.insert(appDevices).values({ identity: ada.id }).returning();
    const { entries } = JSON.parse(readFileSync('drizzle/meta/_journal.json', 'utf8'));
    const tag = entries.find((e: { tag: string }) => e.tag.endsWith('_device_owner')).tag;
    await t.db.execute(sql.raw(readFileSync(join('drizzle', `${tag}.sql`), 'utf8')));
    const of = async (id: string) =>
      (await t.db.select().from(appDevices).where(eq(appDevices.id, id)))[0]!.identity;
    expect(await of(old!.id)).toBe('owner');
    expect(await of(hers!.id)).toBe(ada.id);
  });
});

describe('uploads', () => {
  const upload = (who: string) => call(who, 'POST', 'media', PNG, 'image/png');

  it('stop at a member’s share of the disk, and nobody else’s', async () => {
    expect((await upload(ada.id)).status).toBe(200);
    await recordMedia(t.db, ada.id, bigFile(6 * 1024 ** 3));
    const full = await upload(ada.id);
    expect(full.status).toBe(413);
    expect(full.body.error).toMatch(/room/);
    expect((await upload(bo.id)).status).toBe(200);
    expect((await upload('owner')).status).toBe(200);
  });

  it('count what Sunny sent them too', async () => {
    const id = bigFile(6 * 1024 ** 3);
    const media = [{ id, kind: 'video', mediaType: 'video/mp4', name: 'v', width: 1, height: 1 }];
    await t.db.insert(appMessages).values({
      id: 'sent-0001',
      threadId: appThreadId(ada.id),
      role: 'assistant',
      text: '',
      media,
    });
    expect((await upload(ada.id)).status).toBe(413);
    const image = join(config.runtimeDir, 'pic.png');
    writeFileSync(image, PNG);
    const attachment = { pathOrUrl: image, required: true };
    expect(await app.send(appThreadId(ada.id), { text: '', attachment })).toMatchObject({
      mediaError: expect.stringMatching(/room/),
    });
    expect(await app.send(appThreadId(bo.id), { text: '', attachment })).toHaveProperty('media');
  });

  it('leave nothing behind when they can’t be recorded', async () => {
    const dir = join(config.runtimeDir, 'media', 'app');
    mkdirSync(dir, { recursive: true });
    await t.db.execute(sql`alter table ${appMedia} add constraint no check (false)`);
    expect((await upload(ada.id)).status).toBe(500);
    expect(readdirSync(dir)).toEqual([]);
  });
});

describe('what a phone sends', () => {
  it.each(['messages', 'tasks', 'tasks/0123abcd', 'push', 'families'])(
    'to %s is refused when it is huge',
    async (path) => {
      const body = JSON.stringify({
        id: 'message-0001',
        text: 'hi',
        title: 'x',
        name: 'x',
        pad: 'x'.repeat(2_000_000),
      });
      expect((await call(ada.id, 'POST', path, body)).status).toBe(413);
    },
  );

  it('may be a long message', async () => {
    const body = JSON.stringify({ id: 'message-0001', text: '語'.repeat(20_000) });
    expect((await call(ada.id, 'POST', 'messages', body)).status).toBe(200);
  });
});

describe('a member’s topics', () => {
  const add = (account: Account, file: string, content: string) =>
    execMemoryWrite(config, { kind: 'account', account }, { file, action: 'add', content });
  const owner = () => ({ ...ada, id: 'owner', role: 'owner' as const, identities: [] });

  it('have a largest size and number, which the owner’s don’t', async () => {
    expect(await add(ada, 'topic:big', 'x'.repeat(60_000))).toMatch(/^ERROR.*cap/s);
    expect(await add(owner(), 'topic:big', 'x'.repeat(60_000))).toMatch(/^ok/);
    for (let i = 0; i < 200; i++) expect(await add(ada, `topic:t${i}`, 'x')).toMatch(/^ok/);
    expect(await add(ada, 'topic:one-more', 'x')).toMatch(/^ERROR.*200/s);
    expect(await add(ada, 'topic:t7', 'more')).toMatch(/^ok/);
  });
});

it('the annotation tool’s proxy is for someone signed in to the dashboard', async () => {
  const fetched = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('ok'));
  const ask = async (headers: Record<string, string>) =>
    (await respond(
      agentation,
      // As the toolbar asks, from our own page.
      mockEvent('http://localhost/__agentation/sessions', {
        headers: { 'sec-fetch-site': 'same-origin', ...headers },
      }),
    )) as Response;
  const { id } = await new AuthStore(t.db).createSession('Mac');
  const forApp = signSession(id, `${SECRET}:app`);
  for (const headers of [{}, { cookie: `dash_session=${forApp}` }] as Record<string, string>[])
    expect((await ask(headers)).status).toBe(404);
  expect(fetched).not.toHaveBeenCalled();
  await ask({ cookie: `dash_session=${signSession(id, SECRET)}` });
  expect(fetched).toHaveBeenCalledOnce();
  fetched.mockRestore();
});
