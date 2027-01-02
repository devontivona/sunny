import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { createTestDb, type TestDb } from '../../tests/db.js';
import { makeChannelEvent, makeConfig, OWNER_PHONE } from '../../tests/factories.js';
import { accounts, messages, threadAccounts } from '../db/schema.js';
import { ConversationStore } from '../gateway/store.js';
import { sendblueDmThreadId } from '../gateway/threadId.js';
import {
  accountOfThread,
  accountsOf,
  accountsOfThread,
  adoptThreads,
  appThreadId,
  claimThread,
  initAccounts,
  signUp,
  updateAccount,
} from './index.js';

const KATE = '+15559990000';
const FRIEND = '+15558880000';
const family = [{ name: 'Kate', identities: [KATE, 'U0KATE'] }];

let t: TestDb;
beforeEach(async () => {
  t = await createTestDb();
});
afterEach(() => t.teardown());

describe('seeding', () => {
  it('makes everyone in config.json an owner, in one family, under the ids rows already use', async () => {
    const config = makeConfig({ family });
    const dir = await initAccounts(t.db, config);
    expect(dir.all().map((a) => [a.id, a.name, a.role])).toEqual([
      ['owner', 'Devon', 'owner'],
      [KATE, 'Kate', 'owner'],
    ]);
    expect(dir.byIdentity('u0kate')?.id).toBe(KATE);
    expect(dir.byId(KATE)?.identities[0]).toBe(KATE);
    expect(dir.familiesOf('owner')).toMatchObject([{ name: 'Home', memberIds: ['owner', KATE] }]);
    await initAccounts(t.db, config);
    expect(accountsOf(config).all()).toHaveLength(2);
  });

  it('takes access away from an owner dropped from config.json, and gives it back', async () => {
    await initAccounts(t.db, makeConfig({ family }));
    const without = makeConfig();
    expect((await initAccounts(t.db, without)).byId(KATE)).toBeNull();
    await expect(signUp(t.db, without, { identity: KATE })).rejects.toThrow(/refusing/);
    expect((await initAccounts(t.db, makeConfig({ family }))).byId(KATE)?.role).toBe('owner');
  });

  it('promotes a member who is added to config.json, keeping their account', async () => {
    const config = makeConfig();
    await initAccounts(t.db, config);
    const { account } = await signUp(t.db, config, { identity: KATE });
    const dir = await initAccounts(t.db, makeConfig({ family }));
    expect(dir.byIdentity(KATE)).toMatchObject({ id: account.id, role: 'owner' });
  });
});

describe('signing up', () => {
  it('creates one member per number, and never an owner', async () => {
    const config = makeConfig({ family });
    await initAccounts(t.db, config);
    const made = await Promise.all([
      signUp(t.db, config, { identity: FRIEND, timezone: 'Europe/Paris' }),
      signUp(t.db, config, { identity: '+1 (555) 888-0000' }),
    ]);
    expect(made.map((m) => m.isNew).sort()).toEqual([false, true]);
    expect(made[0]!.account.id).toBe(made[1]!.account.id);
    expect(made[0]!.account).toMatchObject({ role: 'member', name: null });
    expect(made[0]!.account.id).toMatch(/^acc_[0-9a-f]{16}$/);
    // An owner's number signs them in to the account they have.
    expect(await signUp(t.db, config, { identity: KATE })).toMatchObject({
      isNew: false,
      account: { id: KATE, role: 'owner' },
    });
  });

  it('ignores a time zone that is not one', async () => {
    const config = makeConfig();
    await initAccounts(t.db, config);
    const { account } = await signUp(t.db, config, { identity: FRIEND, timezone: 'Mars/Base' });
    expect(account.timezone).toBe(config.timezone);
    await updateAccount(t.db, config, account.id, { name: ' Sam ', timezone: 'Asia/Tokyo' });
    expect(accountsOf(config).byId(account.id)).toMatchObject({
      name: 'Sam',
      timezone: 'Asia/Tokyo',
    });
  });

  it('is nobody once deleted', async () => {
    const config = makeConfig();
    await initAccounts(t.db, config);
    const { account } = await signUp(t.db, config, { identity: FRIEND });
    await t.db.update(accounts).set({ deletedAt: new Date() }).where(eq(accounts.id, account.id));
    const dir = await initAccounts(t.db, config);
    expect(dir.byId(account.id)).toBeNull();
    expect(dir.byIdentity(FRIEND)).toBeNull();
    expect(await accountOfThread(t.db, config, appThreadId(account.id))).toBeNull();
  });
});

describe('names', () => {
  it('only reach people in your families, so a friend called Devon is not Devon', async () => {
    const config = makeConfig({ family });
    await initAccounts(t.db, config);
    const { account } = await signUp(t.db, config, { identity: FRIEND, name: 'Devon' });
    const dir = accountsOf(config);
    expect(dir.resolveFrom(KATE, 'devon')?.id).toBe('owner');
    expect(dir.resolveFrom(account.id, 'Devon')?.id).toBe(account.id);
    expect(dir.resolveFrom(account.id, 'Kate')).toBeNull();
    expect(dir.resolveFrom(account.id, KATE)).toBeNull();
    expect(dir.resolveFrom('acc_nobody', 'Kate')).toBeNull();
  });
});

describe('whose conversation', () => {
  it('goes by the thread, and is nobody rather than the owner when unknown', async () => {
    const config = makeConfig({ family });
    await initAccounts(t.db, config);
    const who = async (thread: string) => (await accountOfThread(t.db, config, thread))?.id ?? null;
    expect(await who('app:dm:owner')).toBe('owner');
    expect(await who(appThreadId(KATE))).toBe(KATE);
    expect(await who(sendblueDmThreadId('+15550000000', KATE))).toBe(KATE);
    expect(await who(sendblueDmThreadId('+15550000000', '+15557777777'))).toBeNull();
    expect(await who('app:dm:bm9ib2R5')).toBeNull();
    expect(await who('slack:D1')).toBeNull();
    expect(await who('subagent:unknown')).toBeNull();
  });

  it('a private chat cannot be claimed twice', async () => {
    const config = makeConfig({ family });
    await initAccounts(t.db, config);
    expect(await claimThread(t.db, 'slack:D1', 'owner')).toBe(true);
    expect(await claimThread(t.db, 'slack:D1', KATE)).toBe(false);
    expect((await accountOfThread(t.db, config, 'slack:D1'))?.id).toBe('owner');
  });

  it('adopts older conversations from who spoke in them', async () => {
    const config = makeConfig({ family });
    const store = new ConversationStore(t.db, 30);
    const say = (threadId: string, senderId: string, isGroup = false) =>
      store.appendInbound(makeChannelEvent({ threadId, senderId, isGroup }));
    await say('slack:D1', 'U0KATE');
    await say('sendblue:x:g:1', KATE, true);
    await say('sendblue:x:g:1', OWNER_PHONE, true);
    await say('slack:D2', 'U0STRANGER');
    await initAccounts(t.db, config);
    await adoptThreads(t.db, config);
    const rows = await t.db.select().from(threadAccounts);
    expect(rows.filter((r) => r.threadId === 'slack:D1').map((r) => r.accountId)).toEqual([KATE]);
    expect(rows.filter((r) => r.threadId === 'slack:D2')).toEqual([]);
    expect(await accountsOfThread(t.db, config, 'sendblue:x:g:1')).toHaveLength(2);
    expect(await accountOfThread(t.db, config, 'sendblue:x:g:1')).toBeNull();
    expect(await t.db.select().from(messages)).toHaveLength(4);
  });
});
