import { createPublicKey, verify, type JsonWebKey } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { mockEvent } from 'nitro/h3';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import handler from '../server/routes/mobile/api/[...].js';
import { configFor, initAccounts, signUp, type Account } from '../src/accounts/index.js';
import { AppAuth } from '../src/app-channel/auth.js';
import { createApp } from '../src/apps/index.js';
import { identityKeys } from '../src/app-channel/identity.js';
import type { SunnyConfig } from '../src/config/index.js';
import { recordMcpProbe, registerMcpServer } from '../src/mcp/registry.js';
import { initMemory, ensureAccountMemory, applyMemoryWrite } from '../src/memory/index.js';
import { createSchedule, FileScheduleRegistry } from '../src/scheduler/index.js';
import { createTestDb, type TestDb } from './db.js';
import { makeConfig } from './factories.js';

const RUNTIME_KEY = Symbol.for('sunny.runtime');
let t: TestDb;
let config: SunnyConfig;
let ada: Account;
let fileSchedules: FileScheduleRegistry;
const ADA = '+15550000003';

beforeEach(async () => {
  t = await createTestDb();
  vi.stubEnv('DASHBOARD_SESSION_SECRET', 'test-secret');
  vi.stubEnv('DASHBOARD_PUBLIC_URL', 'https://sunny.test/');
  config = makeConfig();
  fileSchedules = FileScheduleRegistry.load(config);
  (globalThis as Record<symbol, unknown>)[RUNTIME_KEY] = Promise.resolve({
    db: t.db,
    config,
    gateway: { driverFor: () => ({ tasksChanged: () => {} }) },
    store: {},
    fileSchedules,
  });
  await initAccounts(t.db, config);
  ada = (await signUp(t.db, config, { identity: ADA, name: 'Ada' })).account;
});
afterEach(async () => {
  delete (globalThis as Record<symbol, unknown>)[RUNTIME_KEY];
  vi.unstubAllEnvs();
  await t.teardown();
});

async function call(identity: string, path: string, body?: object): Promise<any> {
  const token = await new AppAuth(t.db, 'test-secret').addDevice('iPhone', identity);
  const reply: unknown = await handler(
    mockEvent(`http://localhost/mobile/api/${path}`, {
      ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
      headers: { authorization: `Bearer ${token}` },
    }),
  );
  return reply instanceof Response ? { status: reply.status } : reply;
}
const connections = (identity: string) => call(identity, 'connections');

it('shows an owner what is connected, without the URL or the name of its key', async () => {
  const dir = config.runtimeDir;
  await registerMcpServer(dir, 'home', {
    url: 'https://home.test/secret-path/mcp?key=secret-key',
    auth: { kind: 'header', credential: 'secret-credential' },
    enabled: true,
    purpose: 'Lights',
  });
  await recordMcpProbe(dir, 'home', {
    at: '2027-01-01T00:00:00Z',
    tools: [{ name: 'light_on', description: 'Turn on a light' }],
  });
  await registerMcpServer(dir, 'places', {
    url: 'https://places.test/mcp',
    auth: { kind: 'oauth' },
    enabled: true,
  });
  await registerMcpServer(dir, 'zoo', { url: 'https://zoo.test/mcp' });

  const reply = await connections('owner');
  expect(reply).toEqual({
    connections: [
      {
        name: 'home',
        host: 'home.test',
        purpose: 'Lights',
        status: 'on',
        tools: [{ name: 'light_on', description: 'Turn on a light' }],
      },
      { name: 'places', host: 'places.test', purpose: null, status: 'needs_sign_in', tools: null },
      { name: 'zoo', host: 'zoo.test', purpose: null, status: 'off', tools: null },
    ],
  });
  expect(JSON.stringify(reply)).not.toContain('secret');

  mkdirSync(join(dir, 'mcp-oauth'), { recursive: true });
  writeFileSync(join(dir, 'mcp-oauth/places.json'), '{"tokens":{"access_token":"x"}}');
  expect(await connections('owner')).toMatchObject({ connections: [{}, { status: 'on' }, {}] });
});

it('shows a member only their own', async () => {
  await registerMcpServer(config.runtimeDir, 'home', { url: 'https://home.test/mcp' });
  expect(await connections(ADA)).toEqual({ connections: [] });
  await registerMcpServer(configFor(config, ada).runtimeDir, 'hers', { url: 'https://hers.test' });
  expect(await connections(ADA)).toMatchObject({ connections: [{ name: 'hers' }] });
  expect(await connections('owner')).toMatchObject({ connections: [{ name: 'home' }] });
});

it('shows each person what Sunny remembers about them, and nothing owners share', async () => {
  await initMemory(config);
  await ensureAccountMemory(config, ada);
  const scope = { kind: 'account', account: ada } as const;
  await applyMemoryWrite(config, scope, { file: 'USER', action: 'add', content: '- Likes figs' });
  await applyMemoryWrite(config, scope, { file: 'topic:garden', action: 'add', content: '# Beds' });

  const hers = await call(ADA, 'memory');
  expect(hers.about).toContain('Likes figs');
  expect(hers.actingShared).toBe(false);
  expect(hers.topics).toMatchObject([{ name: 'garden' }]);
  expect(await call(ADA, 'memory/topics/garden')).toMatchObject({
    text: expect.stringContaining('Beds'),
  });

  const his = await call('owner', 'memory');
  expect(his).toMatchObject({ actingShared: true, topics: [] });
  expect(his.about).not.toContain('figs');
  expect(await call('owner', 'memory/topics/garden')).toEqual({ status: 404 });
  expect(await call('owner', 'memory/topics/..%2f..%2fUSER')).toEqual({ status: 404 });
});

it('shows what is scheduled, soonest first, without Sunny’s own upkeep', async () => {
  await fileSchedules.createStanding({
    accountId: ada.id,
    name: 'Water plants',
    cron: '0 9 * * *',
    prompt: 'Remind her',
  });
  await createSchedule(t.db, {
    kind: 'once',
    spec: new Date(Date.now() + 60_000).toISOString(),
    prompt: 'Call the vet',
    threadId: 'x',
    accountId: ada.id,
    timezone: 'UTC',
  });
  expect(await call(ADA, 'schedules')).toMatchObject({
    schedules: [
      { name: null, prompt: 'Call the vet', repeats: null },
      { name: 'water-plants', prompt: 'Remind her', repeats: 'Every day at 9 AM' },
    ],
  });
  expect(await call('owner', 'schedules')).toEqual({ schedules: [] });
});

it('keeps a favorite for the person who chose it, and only from their own list', async () => {
  const app = (await createApp(t.db, ada.id, { name: 'Figs', url: 'https://figs.test/a' }))!;
  expect(await call(ADA, 'apps')).toMatchObject({ apps: [{ favorite: false }] });
  for (let i = 0; i < 2; i++)
    expect(await call(ADA, `apps/${app.id}/favorite`, { favorite: true })).toEqual({ ok: true });
  expect(await call(ADA, 'apps')).toMatchObject({ apps: [{ favorite: true }] });
  expect(await call('owner', `apps/${app.id}/favorite`, { favorite: true })).toEqual({
    status: 404,
  });
  await call(ADA, `apps/${app.id}/favorite`, { favorite: false });
  expect(await call(ADA, 'apps')).toMatchObject({ apps: [{ favorite: false }] });
});

it('tells an app who opened it, in a token only that app can use', async () => {
  const app = (await createApp(t.db, ada.id, { name: 'Figs', url: 'https://figs.test/a' }))!;
  const { token } = await call(ADA, `apps/${app.id}/identity`, {});
  const [head, body, signature] = token.split('.');
  const read = (part: string) => JSON.parse(Buffer.from(part, 'base64url').toString());
  const [key] = identityKeys(config.runtimeDir).keys;
  expect(read(head)).toMatchObject({ alg: 'ES256', kid: key!.kid });
  expect(key).not.toHaveProperty('d');
  const signedBy = {
    key: createPublicKey({ key: key as JsonWebKey, format: 'jwk' }),
    dsaEncoding: 'ieee-p1363',
  } as const;
  const check = (text: string) =>
    verify('sha256', Buffer.from(text), signedBy, Buffer.from(signature, 'base64url'));
  expect(check(`${head}.${body}`)).toBe(true);
  expect(check(`${head}.${body}x`)).toBe(false);

  const claims = read(body);
  expect(claims).toMatchObject({
    iss: 'https://sunny.test',
    aud: 'https://figs.test',
    name: 'Ada',
  });
  expect(claims.exp - claims.iat).toBe(3600);
  expect(JSON.stringify(claims)).not.toContain('5550000003');
  const again = await call(ADA, `apps/${app.id}/identity`, {});
  expect(read(again.token.split('.')[1]).sub).toBe(claims.sub);

  expect(await call('owner', `apps/${app.id}/identity`, {})).toEqual({ status: 404 });
});
