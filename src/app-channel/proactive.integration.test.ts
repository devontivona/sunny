import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestDb, type TestDb } from '../../tests/db.js';
import { makeConfig } from '../../tests/factories.js';
import { FakeGateway } from '../../tests/fakes/gateway.js';
import { initAccounts } from '../accounts/index.js';
import { appDevices } from '../db/schema.js';
import { MultiChannelGateway } from '../gateway/multiChannel.js';
import { ConversationStore } from '../gateway/store.js';
import { sendblueDmThreadId } from '../gateway/threadId.js';
import { AppGateway } from './gateway.js';
import { appPerson, OWNER_THREAD } from './people.js';
import { proactiveThread } from './proactive.js';

const config = makeConfig({
  owner: { name: 'Devon', identities: ['+15550000001'] },
  family: [{ name: 'Kate', identities: ['+1 (555) 000-0002'] }],
});
const SUNNY = '+15550000009';
const devonText = sendblueDmThreadId(SUNNY, '+15550000001');
const kateText = sendblueDmThreadId(SUNNY, '+15550000002');
const kateApp = appPerson(config, '+15550000002')!.threadId;
const now = () => new Date();

let tdb: TestDb;
let gateway: MultiChannelGateway;
const route = (threadId: string) => proactiveThread({ config, db: tdb.db, gateway }, threadId);
const phone = (d: Partial<typeof appDevices.$inferInsert>) =>
  tdb.db.insert(appDevices).values({ pushToken: 't', lastSeenAt: now(), ...d });

beforeEach(async () => {
  tdb = await createTestDb();
  await initAccounts(tdb.db, config);
  const store = new ConversationStore(tdb.db, 30);
  gateway = new MultiChannelGateway(new FakeGateway(), {
    app: new AppGateway({ config, store, db: tdb.db }),
  });
});
afterEach(() => tdb.teardown());

describe('proactiveThread', () => {
  it('texts when nobody is signed in', async () => {
    expect(await route(devonText)).toBe(devonText);
    expect(await route(kateText)).toBe(kateText);
  });

  it('uses the app only for the person who is signed in', async () => {
    await phone({}); // says nobody's
    expect(await route(devonText)).toBe(devonText);
    await phone({ identity: 'owner' });
    expect(await route(devonText)).toBe(OWNER_THREAD);
    expect(await route(kateText)).toBe(kateText);
    await phone({ identity: '+15550000002' });
    expect(await route(kateText)).toBe(kateApp);
  });

  it.each([
    ['signed out', { revoked: true }],
    ['cannot be notified', { pushToken: null }],
    ['not opened for weeks', { lastSeenAt: new Date(Date.now() - 15 * 86_400_000) }],
  ])('texts when the phone is %s', async (_name, device) => {
    await phone(device);
    expect(await route(devonText)).toBe(devonText);
  });

  it('leaves groups, other channels and strangers alone', async () => {
    await phone({});
    const group = `sendblue:${Buffer.from(SUNNY).toString('base64url')}:g:abc`;
    const stranger = sendblueDmThreadId(SUNNY, '+15559999999');
    for (const t of [group, stranger, 'slack:D1:1.2', 'loopback:x', OWNER_THREAD])
      expect(await route(t)).toBe(t);
  });

  it('texts when the app channel is off', async () => {
    await phone({});
    const off = { config, db: tdb.db, gateway: new FakeGateway() };
    expect(await proactiveThread(off, devonText)).toBe(devonText);
  });
});
