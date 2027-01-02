import { eq, sql } from 'drizzle-orm';
import { mockEvent } from 'nitro/h3';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, type TestDb } from './db.js';
import { makeConfig } from './factories.js';
import { FakeTwilio, TWILIO_ENV } from './fakes/twilio.js';
import { appThreadId, initAccounts } from '../src/accounts/index.js';
import { AppAuth } from '../src/app-channel/auth.js';
import { LIMITS } from '../src/app-channel/signInLimits.js';
import type { SunnyConfig } from '../src/config/index.js';
import { verifySession } from '../src/dashboard/auth/session.js';
import { AuthStore } from '../src/dashboard/auth/store.js';
import { accountIdentities, accounts, appDevices, signInLimits } from '../src/db/schema.js';
import handler from '../server/routes/mobile/api/[...].js';

/** Signing in by text, through the real route, database and accounts, with a fake Twilio. */

const RUNTIME_KEY = Symbol.for('sunny.runtime');
const SECRET = 'test-session-secret';
const DEVON = '+12125550100';
const KATE = '+12125550101';
const FRIEND = '+12125550123';
/** Valid, distinct and fictional. */
const number = (n: number) => `+1212555${String(1000 + n)}`;

let t: TestDb;
let config: SunnyConfig;
let twilio: FakeTwilio;
let logged: string[];

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(() => t.teardown());

beforeEach(async () => {
  await t.db.execute(
    sql`truncate accounts, families, app_devices, sign_in_limits, access_requests cascade`,
  );
  config = makeConfig({
    owner: { name: 'Devon', identities: [DEVON] },
    family: [{ name: 'Kate', identities: [KATE] }],
    timezone: 'America/New_York',
  });
  await initAccounts(t.db, config);
  twilio = new FakeTwilio().install();
  for (const [k, v] of Object.entries({ ...TWILIO_ENV, DASHBOARD_SESSION_SECRET: SECRET }))
    vi.stubEnv(k, v);
  logged = [];
  for (const level of ['log', 'warn', 'error'] as const)
    vi.spyOn(console, level).mockImplementation((...args) => {
      logged.push(JSON.stringify(args));
    });
  (globalThis as Record<symbol, unknown>)[RUNTIME_KEY] = Promise.resolve({
    db: t.db,
    config,
    gateway: { driverFor: () => ({ history: async () => [] }) },
  });
});

afterEach(async () => {
  delete (globalThis as Record<symbol, unknown>)[RUNTIME_KEY];
  // Whatever a test did, no number or code may have been logged.
  const all = logged.join('\n');
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  const secrets = [
    ...twilio.texts.flatMap((x) => [x.to, x.to.slice(2), x.code]),
    DEVON,
    KATE,
    FRIEND,
  ];
  for (const s of secrets) expect(all).not.toContain(s);
});

interface Reply {
  status: number;
  body: Record<string, unknown>;
  headers: Headers;
}

async function call(
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<Reply> {
  const event = mockEvent(`http://localhost/mobile/api/${path}`, {
    method,
    headers: { 'cf-connecting-ip': '203.0.113.1', ...headers },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
  const res = (await handler(event)) as unknown;
  if (!(res instanceof Response))
    return { status: 200, body: res as Record<string, unknown>, headers: new Headers() };
  return {
    status: res.status,
    body: (await res.json()) as Record<string, unknown>,
    headers: res.headers,
  };
}

const from = (ip: string) => ({ 'cf-connecting-ip': ip });
const start = (phone: unknown, ip?: string) =>
  call('POST', 'auth/start', { phone }, ip ? from(ip) : {});
const verify = (phone: string, code: string, extra: object = {}, ip?: string) =>
  call('POST', 'auth/verify', { phone, code, ...extra }, ip ? from(ip) : {});
/** Start and verify. `typed` is how the number was typed each time. */
async function signIn(phone: string, extra: object = {}, typed = phone): Promise<Reply> {
  expect((await start(typed)).status).toBe(200);
  return verify(typed, twilio.codeFor(phone), extra);
}
/** Let time pass for every limit, as Postgres sees it. */
const later = (minutes: number) =>
  t.db.execute(
    sql`update sign_in_limits set resets_at = resets_at - make_interval(mins => ${minutes})`,
  );
const wrong = (phone: string) => (twilio.codeFor(phone) === '000000' ? '111111' : '000000');
const count = async () => (await t.db.select().from(accounts)).length;
async function deviceOf(token: unknown) {
  const id = verifySession(String(token), `${SECRET}:app`);
  const [row] = await t.db.select().from(appDevices).where(eq(appDevices.id, id!));
  return row!;
}

describe('signing up', () => {
  it('makes a member account for a new number, and signs in to it after that', async () => {
    const about = { device: 'Sam’s iPhone <b>', timezone: 'Europe/Paris' };
    const made = await signIn(FRIEND, about, '(212) 555-0123');
    expect(made).toMatchObject({ status: 200, body: { isNew: true } });
    const device = await deviceOf(made.body.token);
    expect(device.deviceHint).toBe('Sams iPhone b');
    const [account] = await t.db.select().from(accounts).where(eq(accounts.id, device.identity!));
    expect(account).toMatchObject({ role: 'member', timezone: 'Europe/Paris', welcomedAt: null });

    const again = await signIn(FRIEND, { timezone: 'Asia/Tokyo' }, '+1 212-555-0123');
    expect(again).toMatchObject({ status: 200, body: { isNew: false } });
    expect((await deviceOf(again.body.token)).identity).toBe(account!.id);
    const [after] = await t.db.select().from(accounts).where(eq(accounts.id, account!.id));
    expect(after!.timezone).toBe('Europe/Paris');
    expect(await count()).toBe(3);
  });

  it('uses the default time zone when theirs isn’t one', async () => {
    const made = await signIn(FRIEND, { timezone: '+01:00' });
    const { identity } = await deviceOf(made.body.token);
    const [account] = await t.db.select().from(accounts).where(eq(accounts.id, identity!));
    expect(account!.timezone).toBe('America/New_York');
  });

  it('ignores anything in the request that names an account or role', async () => {
    const made = await signIn(FRIEND, {
      role: 'owner',
      id: 'owner',
      account: 'owner',
      accountId: 'owner',
      identity: DEVON,
      name: 'Devon',
    });
    const { identity } = await deviceOf(made.body.token);
    expect(identity).toMatch(/^acc_/);
    const [account] = await t.db.select().from(accounts).where(eq(accounts.id, identity!));
    expect(account).toMatchObject({ role: 'member', name: null });
  });

  it('makes one account, and lets one in, when the same code arrives many times at once', async () => {
    twilio.neverForget = true;
    await start(FRIEND);
    const code = twilio.codeFor(FRIEND);
    const replies = await Promise.all(Array.from({ length: 4 }, () => verify(FRIEND, code, {})));
    expect(replies.map((r) => r.status).sort()).toEqual([200, 410, 410, 410]);
    expect(await count()).toBe(3);
    expect(await t.db.select().from(appDevices)).toHaveLength(1);
  });

  it('makes one account when two sign-ups with their own codes finish together', async () => {
    twilio.neverForget = true;
    await start(FRIEND);
    const code = twilio.codeFor(FRIEND);
    const replies = await Promise.all([
      verify(FRIEND, code),
      start(FRIEND).then(() => verify(FRIEND, code)),
      start(FRIEND).then(() => verify(FRIEND, code)),
    ]);
    const made = replies.filter((r) => r.status === 200);
    expect(made.length).toBeGreaterThanOrEqual(1);
    expect(made.filter((r) => r.body.isNew)).toHaveLength(1);
    const ids = await Promise.all(made.map(async (r) => (await deviceOf(r.body.token)).identity));
    expect(new Set(ids).size).toBe(1);
    expect(await count()).toBe(3);
  });
});

describe('people Sunny already knows', () => {
  it('sign in to the account they have', async () => {
    const devon = await signIn(DEVON, { timezone: 'Asia/Tokyo' });
    expect(devon).toMatchObject({ status: 200, body: { isNew: false } });
    expect((await deviceOf(devon.body.token)).identity).toBe('owner');
    const [owner] = await t.db.select().from(accounts).where(eq(accounts.id, 'owner'));
    expect(owner).toMatchObject({ role: 'owner', timezone: 'America/New_York' });

    const kate = await signIn(KATE);
    expect(kate).toMatchObject({ status: 200, body: { isNew: false } });
    expect((await deviceOf(kate.body.token)).identity).toBe(KATE);
    expect(await count()).toBe(2);
    const messages = await call('GET', 'messages', undefined, {
      authorization: `Bearer ${String(kate.body.token)}`,
    });
    expect(messages).toMatchObject({ status: 200, body: { messages: [] } });
  });

  it('read their own messages with the token they get, and so does someone new', async () => {
    const asked: string[] = [];
    (globalThis as Record<symbol, unknown>)[RUNTIME_KEY] = Promise.resolve({
      db: t.db,
      config,
      gateway: {
        driverFor: () => ({
          history: async (threadId: string) => {
            asked.push(threadId);
            return [];
          },
        }),
      },
    });
    const ids: string[] = [];
    for (const phone of [DEVON, KATE, FRIEND]) {
      const { body } = await signIn(phone);
      ids.push((await deviceOf(body.token)).identity!);
      const reply = await call('GET', 'messages', undefined, {
        authorization: `Bearer ${String(body.token)}`,
      });
      expect(reply).toMatchObject({ status: 200, body: { messages: [] } });
    }
    expect(ids).toEqual(['owner', KATE, expect.stringMatching(/^acc_[0-9a-f]{16}$/)]);
    expect(asked).toEqual(ids.map(appThreadId));
  });

  it('keep the tokens they have, and the older way to pair', async () => {
    const auth = new AppAuth(t.db, SECRET);
    const pairing = await auth.begin('iPhone', KATE);
    const id = verifySession(pairing.pairToken, `${SECRET}:app-pair`);
    await new AuthStore(t.db).approveRequest(id!);
    const polled = await call('GET', 'pair', undefined, { 'x-pair-token': pairing.pairToken });
    expect(polled.body).toMatchObject({ state: 'approved' });
    const old = await auth.addDevice('iPhone', 'owner');
    for (const token of [polled.body.token, old]) {
      const reply = await call('GET', 'messages', undefined, {
        authorization: `Bearer ${String(token)}`,
      });
      expect(reply.status).toBe(200);
    }
  });

  it('can’t be told apart from strangers before the code is right', async () => {
    const replies = async (phone: string, ip: string) => {
      const seen = [await start(phone, ip), await verify(phone, '000000', {}, ip)];
      for (let i = 0; i < 4; i++) seen.push(await verify(phone, '000000', {}, ip));
      seen.push(await start(phone, ip));
      return seen.map((r) => [r.status, r.body]);
    };
    expect(await replies(DEVON, '203.0.113.5')).toEqual(await replies(FRIEND, '203.0.113.6'));
  });

  it('removed by the host: refused, but only once the number is theirs', async () => {
    config = makeConfig({ owner: { name: 'Devon', identities: [DEVON] } });
    await initAccounts(t.db, config);
    (globalThis as Record<symbol, unknown>)[RUNTIME_KEY] = Promise.resolve({
      db: t.db,
      config,
      gateway: { driverFor: () => ({}) },
    });
    expect((await start(KATE)).status).toBe(200);
    expect(await verify(KATE, wrong(KATE))).toMatchObject({ status: 400 });
    expect(await verify(KATE, twilio.codeFor(KATE))).toMatchObject({
      status: 403,
      body: { error: 'That number can’t sign in to Sunny.' },
    });
    expect(await t.db.select().from(appDevices)).toHaveLength(0);
  });
});

describe('codes', () => {
  it('can’t be used twice, or for another number', async () => {
    await start(FRIEND);
    const code = twilio.codeFor(FRIEND);
    await start(number(1));
    expect((await verify(number(1), code)).status).toBe(400);
    expect((await verify(FRIEND, ` ${code.slice(0, 3)}-${code.slice(3)}`)).status).toBe(200);
    expect(await verify(FRIEND, code)).toMatchObject({
      status: 410,
      body: { error: 'That code has expired. Get a new one.' },
    });
  });

  it('expire, by Twilio’s clock or ours', async () => {
    await start(FRIEND);
    twilio.expire(FRIEND);
    expect((await verify(FRIEND, '123456')).status).toBe(410);
    await start(FRIEND);
    await later(11);
    const asked = twilio.requests.length;
    expect((await verify(FRIEND, twilio.codeFor(FRIEND))).status).toBe(410);
    expect(twilio.requests).toHaveLength(asked);
  });

  it('never asked for are never checked', async () => {
    expect((await verify(FRIEND, '123456')).status).toBe(410);
    expect(twilio.requests).toHaveLength(0);
  });

  it('that are wrong five times stop working, and a resend doesn’t help', async () => {
    await start(FRIEND);
    for (let i = 0; i < 4; i++)
      expect(await verify(FRIEND, wrong(FRIEND))).toMatchObject({
        status: 400,
        body: { error: 'That code isn’t right.' },
      });
    expect(await verify(FRIEND, wrong(FRIEND))).toMatchObject({
      status: 429,
      body: { error: 'Too many tries. Try again in 10 minutes.' },
    });
    const asked = twilio.requests.length;
    expect((await verify(FRIEND, twilio.codeFor(FRIEND))).status).toBe(429);
    expect((await start(FRIEND)).status).toBe(429);
    expect(twilio.requests).toHaveLength(asked);
    expect(await count()).toBe(2);

    await later(11);
    twilio.expire(FRIEND);
    expect((await signIn(FRIEND)).status).toBe(200);
  });

  it('can’t be guessed faster by guessing at once', async () => {
    await start(FRIEND);
    await Promise.all(Array.from({ length: 20 }, () => verify(FRIEND, wrong(FRIEND))));
    expect(twilio.requests.filter((r) => r.resource === 'VerificationCheck')).toHaveLength(5);
  });

  it('that can’t be codes don’t use up a try', async () => {
    await start(FRIEND);
    for (const junk of ['', 'abcdef', '123', '12345678901', '１２３４５６'])
      expect((await verify(FRIEND, junk)).status).toBe(400);
    expect((await verify(FRIEND, twilio.codeFor(FRIEND))).status).toBe(200);
  });
});

describe('limits', () => {
  it('cap texts to one number, even at once and from many addresses', async () => {
    const replies = await Promise.all(
      Array.from({ length: 8 }, (_, i) => start(FRIEND, `198.51.100.${i}`)),
    );
    expect(replies.filter((r) => r.status === 200)).toHaveLength(3);
    expect(twilio.texts).toHaveLength(3);
    const refused = replies.find((r) => r.status === 429)!;
    expect(refused.body.error).toBe('Too many tries. Try again in 10 minutes.');
    expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(590);
    await later(11);
    expect((await start(FRIEND)).status).toBe(200);
  });

  it('cap a number’s texts in a day', async () => {
    for (let i = 0; i < 12; i++) {
      await start(FRIEND, `198.51.100.${i}`);
      await later(11);
    }
    expect(twilio.texts).toHaveLength(8);
    expect((await start(FRIEND)).body.error).toMatch(/^Too many tries\. Try again in 2\d hours\.$/);
  });

  it('cap one address, counting an IPv6 /64 as one', async () => {
    for (let i = 0; i < 12; i++) await start(number(i), `2001:db8:1:2::${i + 1}`);
    expect(twilio.texts).toHaveLength(LIMITS.textsPerIp[0][0]);
    expect((await start(number(50), '2001:db8:1:3::1')).status).toBe(200);
  });

  it('ignore X-Forwarded-For', async () => {
    for (let i = 0; i < 12; i++)
      await call('POST', 'auth/start', { phone: number(i) }, { 'x-forwarded-for': `10.0.0.${i}` });
    expect(twilio.texts).toHaveLength(LIMITS.textsPerIp[0][0]);
  });

  it('cap everyone together, however many numbers and addresses are used', async () => {
    const replies = await Promise.all(
      Array.from({ length: 40 }, (_, i) => start(number(i), `198.51.100.${i}`)),
    );
    expect(twilio.texts).toHaveLength(LIMITS.textsOverall[0][0]);
    expect(replies.find((r) => r.status === 429)!.body.error).toBe(
      'Sunny is sending too many codes right now. Try again in 1 hour.',
    );
  });

  it('are not used up for everyone by one person’s refused requests', async () => {
    for (let i = 0; i < 60; i++) await start(FRIEND, '198.51.100.1');
    expect((await start(number(1), '198.51.100.2')).status).toBe(200);
  });

  it('cap the codes one address can try', async () => {
    for (let i = 0; i < LIMITS.triesPerIp[0][0]; i++)
      expect((await verify(number(i), '123456')).status).toBe(410);
    expect((await verify(number(99), '123456')).status).toBe(429);
  });

  it('live in the database, without the numbers, and are cleared when over', async () => {
    await start(FRIEND);
    const rows = await t.db.select().from(signInLimits);
    expect(rows.length).toBeGreaterThan(5);
    expect(JSON.stringify(rows)).not.toContain('2125550123');
    expect(JSON.stringify(rows)).not.toContain('203.0.113.1');
    await later(60 * 25);
    await start(number(1));
    const keys = (await t.db.select().from(signInLimits)).map((r) => r.key);
    expect(rows.filter((r) => keys.includes(r.key) && r.key.startsWith('code:'))).toEqual([]);
  });
});

describe('what goes wrong', () => {
  it.each([undefined, '', 'hello', '12345', 42, null, { a: 1 }])(
    'a phone number of %j',
    async (phone) => {
      expect(await start(phone)).toMatchObject({
        status: 400,
        body: { error: 'That doesn’t look like a phone number.' },
      });
    },
  );

  it.each(['+447700900123', '+18765550123', '+19005550123', '+8821612345678'])(
    'a number Sunny won’t text: %s',
    async (phone) => {
      expect(await start(phone)).toMatchObject({
        status: 400,
        body: { error: 'Sunny can’t text that number.' },
      });
      expect((await verify(phone, '123456')).status).toBe(400);
      expect(twilio.requests).toHaveLength(0);
      expect(await t.db.select().from(signInLimits)).toHaveLength(0);
    },
  );

  it('a body that is broken or huge', async () => {
    for (const body of ['{', '[]', 'null', JSON.stringify({ phone: FRIEND, x: 'x'.repeat(9000) })])
      expect((await call('POST', 'auth/start', body)).status).toBe(400);
    expect(twilio.requests).toHaveLength(0);
  });

  it.each(Object.keys(TWILIO_ENV))('no %s', async (name) => {
    vi.stubEnv(name, '');
    for (const reply of [await start(FRIEND), await verify(FRIEND, '123456')])
      expect(reply).toMatchObject({
        status: 503,
        body: { error: 'Sunny can’t text codes yet: Twilio isn’t set up.' },
      });
  });

  it.each([
    [{ http: 400, code: 60200 }, 400, 'Sunny can’t text that number.'],
    [{ http: 403, code: 60205 }, 400, 'Sunny can’t text that number.'],
    [{ http: 403, code: 60410 }, 400, 'Sunny can’t text that number.'],
    [{ http: 429, code: 60203 }, 429, 'Too many tries. Try again in 10 minutes.'],
    [{ http: 401, code: 20003 }, 503, /^Sunny can’t send or check codes right now/],
    [{ http: 404, code: 20404 }, 503, /^Sunny can’t send or check codes right now/],
    [{ http: 500, code: 0 }, 503, /^Sunny can’t send or check codes right now/],
    ['network' as const, 503, /^Sunny can’t send or check codes right now/],
  ])('Twilio refusing to send: %j', async (failure, status, error) => {
    twilio.failWith = failure;
    const reply = await start(FRIEND);
    expect(reply.status).toBe(status);
    expect(reply.body.error).toMatch(error);
  });

  it.each([
    [{ http: 429, code: 60202 }, 429],
    [{ http: 404, code: 20404 }, 410],
    [{ http: 400, code: 60200 }, 400],
    [{ http: 401, code: 20003 }, 503],
    [{ http: 503, code: 0 }, 503],
    ['network' as const, 503],
  ])('Twilio refusing to check: %j', async (failure, status) => {
    await start(FRIEND);
    twilio.failWith = failure;
    expect((await verify(FRIEND, twilio.codeFor(FRIEND))).status).toBe(status);
    expect(await count()).toBe(2);
    expect(await t.db.select().from(appDevices)).toHaveLength(0);
  });

  it('the database failing says nothing about the number, here or in the logs', async () => {
    await start(FRIEND);
    await t.db.execute(sql`alter table account_identities rename to gone`);
    expect(await verify(FRIEND, twilio.codeFor(FRIEND))).toMatchObject({
      status: 503,
      body: { error: 'Something went wrong on Sunny’s side. Try again in a few minutes.' },
    });
    expect(logged.join()).toContain('sign-in failed');
    await t.db.execute(sql`alter table gone rename to account_identities`);
  });
});

it('asking for a code only asks Twilio', async () => {
  await start(FRIEND);
  expect(twilio.requests).toEqual([
    {
      resource: 'Verifications',
      authorization: `Basic ${Buffer.from('ACfake-account:fake-auth-token').toString('base64')}`,
    },
  ]);
  // Asking for a code creates nothing.
  expect(await t.db.select().from(accountIdentities)).toHaveLength(2);
});
