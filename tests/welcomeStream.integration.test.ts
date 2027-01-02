import { mockEvent } from 'nitro/h3';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import handler from '../server/routes/mobile/api/[...].js';
import { initAccounts, signUp } from '../src/accounts/index.js';
import { AppAuth } from '../src/app-channel/auth.js';
import { AppGateway } from '../src/app-channel/gateway.js';
import { ConversationStore } from '../src/gateway/store.js';
import type { ChannelEvent } from '../src/gateway/types.js';
import { createTestDb, type TestDb } from './db.js';
import { makeConfig } from './factories.js';

const SECRET = 'test-session-secret';
const RUNTIME_KEY = Symbol.for('sunny.runtime');
let t: TestDb;
let config: ReturnType<typeof makeConfig>;
const inbound = vi.fn(async (_event: ChannelEvent) => {});

beforeEach(async () => {
  vi.stubEnv('DASHBOARD_SESSION_SECRET', SECRET);
  inbound.mockClear();
  t = await createTestDb();
  config = makeConfig();
  await initAccounts(t.db, config);
  const store = new ConversationStore(t.db, 30);
  const app = new AppGateway({ config, store, db: t.db, push: async () => [] });
  app.onInbound(inbound);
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

/** What the app is sent before `ready`. */
async function open(accountId: string): Promise<{ type: string; on?: boolean }[]> {
  const token = await new AppAuth(t.db, SECRET).addDevice('phone', accountId);
  const reply = await (handler as unknown as (e: unknown) => Promise<unknown>)(
    mockEvent('http://localhost/mobile/api/stream', {
      headers: { authorization: `Bearer ${token}` },
    }),
  );
  const body = reply instanceof Response ? reply.body! : (reply as ReadableStream);
  const reader = body.getReader();
  let text = '';
  while (!text.includes('"ready"')) {
    const { value, done } = await reader.read();
    if (done) break;
    text += typeof value === 'string' ? value : new TextDecoder().decode(value as Uint8Array);
  }
  void reader.cancel();
  return text
    .split('\n')
    .filter((l) => l.startsWith('data: '))
    .map((l) => JSON.parse(l.slice(6)) as { type: string; on?: boolean });
}

it('opening the app for the first time shows Sunny typing, and starts one turn', async () => {
  const { account } = await signUp(t.db, config, { identity: '+15550000003' });
  expect(await open(account.id)).toEqual([{ type: 'typing', on: true }, { type: 'ready' }]);
  expect(inbound).toHaveBeenCalledOnce();
  expect(inbound.mock.calls[0]![0]).toMatchObject({ messageId: `welcome-${account.id}` });
});

it('opening it as an owner does not', async () => {
  expect(await open('owner')).toEqual([{ type: 'typing', on: false }, { type: 'ready' }]);
  expect(inbound).not.toHaveBeenCalled();
});
