import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { H3, type EventHandler } from 'nitro/h3';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, type TestDb } from './db.js';
import { makeConfig } from './factories.js';
import { FakeGateway } from './fakes/gateway.js';
import guardPlugin from '../plugins/guard.js';
import { signSession } from '../src/dashboard/auth/session.js';
import { AuthStore } from '../src/dashboard/auth/store.js';
import { accessRequests, dashboardSessions, messages } from '../src/db/schema.js';
import { guard, EXEMPT } from '../src/net/guard.js';

/**
 * Members' apps at `<name>.snny.ai` are same-site with the dashboard. Every route file, behind the
 * real guard plugin, against what a page on one of those apps could send.
 */

const RUNTIME_KEY = Symbol.for('sunny.runtime');
const SECRET = 'test-session-secret';
const ROUTES = join(process.cwd(), 'server', 'routes');

let t: TestDb;
let store: AuthStore;
let gateway: FakeGateway;
let home: string;
let webhooks: string[];
let app: { fetch: (req: Request) => Response | Promise<Response> };

/** The route files as Nitro would serve them: path, and method when the file name has one. */
const routeFiles = readdirSync(ROUTES, { recursive: true, encoding: 'utf8' })
  .filter((f) => f.endsWith('.ts'))
  .map((file) => {
    const [, path, method] = /^(.*?)(?:\.(get|post|put|patch|delete))?\.ts$/.exec(file)!;
    const route = `/${path!.replace('[...]', '**').replace(/\[(\w+)\]/g, ':$1')}`;
    return { file, route, method: method?.toUpperCase() };
  });

beforeAll(async () => {
  t = await createTestDb();
  store = new AuthStore(t.db);
  const h3 = new H3();
  for (const { file, route, method } of routeFiles) {
    const { default: handler } = (await import(join(ROUTES, file))) as { default: EventHandler };
    if (method) h3.on(method as 'GET', route, handler);
    else h3.all(route, handler);
  }
  // Nitro's static files, and something that tries to open itself up.
  h3.get('/', () => new Response('the dashboard', { headers: { 'content-type': 'text/html' } }));
  h3.get('/open', () => new Response('', { headers: { 'access-control-allow-origin': '*' } }));
  app = { fetch: (req) => h3.fetch(req) };
  guardPlugin(app);
});
afterAll(() => t.teardown());

beforeEach(async () => {
  await t.db.delete(accessRequests);
  await t.db.delete(dashboardSessions);
  await t.db.delete(messages);
  await t.db.insert(messages).values({
    channel: 'imessage',
    threadId: 'sendblue:owner:contact',
    messageId: 'seed-owner',
    role: 'user',
    senderId: '+15551230000',
    text: 'hi',
    isOwner: true,
    timestamp: new Date(),
  });
  vi.stubEnv('DASHBOARD_SESSION_SECRET', SECRET);
  vi.stubEnv('DASHBOARD_DEV_OPEN', undefined);
  vi.stubEnv('DASHBOARD_PUBLIC_URL', 'https://snny.ai');
  home = mkdtempSync(join(tmpdir(), 'shared-domain-'));
  gateway = new FakeGateway();
  webhooks = [];
  const handleWebhook = async (req: Request) => {
    webhooks.push(new URL(req.url).pathname);
    return new Response('ok');
  };
  (globalThis as Record<symbol, unknown>)[RUNTIME_KEY] = Promise.resolve({
    db: t.db,
    config: makeConfig({ runtimeDir: home }),
    gateway: Object.assign(gateway, { handleWebhook }),
    store: {},
  });
});
afterEach(() => {
  delete (globalThis as Record<symbol, unknown>)[RUNTIME_KEY];
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

type Headers_ = Record<string, string>;
/** What a browser sends for a page of snny.ai itself, and for one of a member's app. */
const OURS: Headers_ = { origin: 'https://snny.ai', 'sec-fetch-site': 'same-origin' };
const EVIL: Headers_ = { origin: 'https://evil.snny.ai', 'sec-fetch-site': 'same-site' };

let ip = 0;
const send = async (
  method: string,
  path: string,
  headers: Headers_ = {},
  base = 'https://snny.ai',
) =>
  app.fetch(
    new Request(base + path, {
      method,
      // Each its own address, so the limit on access requests stays out of the way.
      headers: { host: new URL(base).host, 'cf-connecting-ip': `10.0.0.${++ip}`, ...headers },
    }),
  );

const signedIn = async (name = '__Host-dash_session') => {
  const session = await store.createSession('Mac/Safari');
  return { id: session.id, cookie: `${name}=${signSession(session.id, SECRET)}` };
};
/** The cookies a browser would be left with. */
const keeps = (res: Response) =>
  res.headers.getSetCookie().filter((c) => !/Max-Age=0/i.test(c) && !/^[^=]+=;/.test(c));
const drops = (res: Response) =>
  res.headers.getSetCookie().filter((c) => /Max-Age=0/i.test(c) || /^[^=]+=;/.test(c));
const sessionValid = async (id: string) => (await store.getValidSession(id)) !== null;

describe('a request forged by a page on another subdomain', () => {
  it('cannot sign the owner out', async () => {
    const { id, cookie } = await signedIn();
    const res = await send('POST', '/dashboard/api/auth/logout', { ...EVIL, cookie });
    expect(res.status).toBe(403);
    expect(await sessionValid(id)).toBe(true);
  });

  it('cannot ask for access, which texts the owner', async () => {
    const res = await send('POST', '/dashboard/api/auth/request', EVIL);
    expect(res.status).toBe(403);
    expect(gateway.sent).toHaveLength(0);
  });

  it('cannot approve a request, even knowing the link', async () => {
    const row = await store.createRequest('Mac/Safari');
    const link = `/dashboard/api/auth/approve?rid=${row.id}&secret=${row.secret}`;
    expect((await send('POST', link, EVIL)).status).toBe(403);
    expect((await store.getRequest(row.id))?.status).toBe('pending');
    expect((await send('GET', link)).status).toBe(200); // tapped in a text
    expect((await store.getRequest(row.id))?.status).toBe('pending');
    expect((await send('POST', link, OURS)).status).toBe(200);
    expect((await store.getRequest(row.id))?.status).toBe('approved');
  });

  it('cannot use the status GET to spend an approved request', async () => {
    const row = await store.createRequest('Mac/Safari');
    await store.approveRequest(row.id);
    const cookie = `__Host-dash_pending=${row.id}`;
    // An <img> sends no Origin.
    for (const from of [EVIL, { 'sec-fetch-site': 'same-site' }, {}]) {
      const res = await send('GET', '/dashboard/api/auth/status', { ...from, cookie });
      expect(res.status).toBe(403);
      expect(keeps(res)).toEqual([]);
    }
    expect((await store.getRequest(row.id))?.status).toBe('approved');
    const gated = await send('GET', '/dashboard/api/people', { ...EVIL, cookie });
    expect(gated.status).toBe(401);
    expect((await store.getRequest(row.id))?.status).toBe('approved');
  });

  it('cannot reach the annotation server', async () => {
    const { cookie } = await signedIn();
    expect((await send('GET', '/__agentation/sessions', { ...EVIL, cookie })).status).toBe(404);
    expect((await send('POST', '/__agentation/sessions', { ...EVIL, cookie })).status).toBe(403);
  });

  it.each([
    ['no Origin at all', {}],
    ['a sandboxed page', { origin: 'null', 'sec-fetch-site': 'cross-site' }],
    ['our name over http', { origin: 'http://snny.ai', 'sec-fetch-site': 'cross-site' }],
    ['our name on another port', { origin: 'https://snny.ai:8443' }],
    ['www', { origin: 'https://www.snny.ai', 'sec-fetch-site': 'same-site' }],
    ['a name that starts like ours', { origin: 'https://snny.ai.evil.com' }],
  ])('is refused from %s', async (_, from) => {
    const { id, cookie } = await signedIn();
    const res = await send('POST', '/dashboard/api/auth/logout', { ...from, cookie } as Headers_);
    expect(res.status).toBe(403);
    expect(await sessionValid(id)).toBe(true);
  });
});

describe('every route file', () => {
  const samplePath = (route: string) => route.replace('**', 'x').replace(/:\w+/g, 'x');

  it('refuses a forged change unless it is exempt by name', async () => {
    const exempt: string[] = [];
    for (const { file, route, method } of routeFiles) {
      if (method === 'GET') continue;
      const res = await send('POST', samplePath(route), EVIL);
      const refused =
        res.status === 403 && (await res.clone().text()).includes('cross-origin request refused');
      if (!refused) exempt.push(file);
    }
    expect(exempt.sort()).toEqual([
      'mobile/api/[...].ts',
      'test/inbound.post.ts',
      'webhooks/sendblue.post.ts',
      'webhooks/slack.post.ts',
    ]);
  });

  it('is known here, so that a new GET gets looked at for effects', () => {
    expect(
      routeFiles
        .filter((r) => r.method !== 'POST')
        .map((r) => r.file)
        .sort(),
    ).toEqual([
      '__agentation/[...].ts', // checks the origin itself
      'cb/[token].get.ts', // has an effect; exempt: a provider's redirect
      'dashboard/[...].get.ts', // reads
      'dashboard/api/[...].ts', // auth/status checks the origin itself; mcp/oauth/callback is exempt
      'health.get.ts', // reads
      'identity/keys.get.ts', // a public key
      'media/[token].get.ts', // reads
      'mobile/api/[...].ts', // needs a bearer token
      's/[hash].get.ts', // reads
      'test/outbound.get.ts', // reads
    ]);
  });

  it('has a reason for each exemption', () => {
    expect(EXEMPT.map((e) => e.path)).toEqual([
      '/webhooks/sendblue',
      '/webhooks/slack',
      '/mobile/api/',
      '/test/inbound',
      '/.well-known/workflow/',
    ]);
  });
});

describe('callers that are not our pages', () => {
  it('the webhook, with no Origin, gets through', async () => {
    expect((await send('POST', '/webhooks/sendblue')).status).toBe(200);
    expect(webhooks).toEqual(['/webhooks/sendblue']);
  });

  it('the iOS app, with no Origin, reaches its API', async () => {
    // Not set up in this test, which is its own answer and not the guard's.
    for (const [method, path] of [
      ['POST', 'auth/start'],
      ['POST', 'messages'],
      ['DELETE', 'account'],
      ['GET', 'stream'],
    ])
      expect((await send(method!, `/mobile/api/${path}`)).status, path).toBe(503);
  });

  it('OAuth redirects arrive from the provider’s site', async () => {
    const from = { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate' };
    const mcp = await send('GET', '/dashboard/api/mcp/oauth/callback?code=a&state=b', from);
    expect(await mcp.text()).toContain('state mismatch');
    const cb = await send('GET', `/cb/${'a'.repeat(22)}?code=a`, from);
    expect(await cb.text()).toContain('Link not active');
  });
});

describe('the dashboard’s cookies', () => {
  it('pairs a browser with __Host- cookies, start to finish', async () => {
    const asked = await send('POST', '/dashboard/api/auth/request', OURS);
    expect(asked.status).toBe(200);
    expect(gateway.sent).toHaveLength(1);
    const [pending] = keeps(asked);
    expect(pending).toMatch(/^__Host-dash_pending=/);
    const { requestId } = (await asked.json()) as { requestId: string };

    const cookie = pending!.split(';')[0]!;
    const waiting = await send('GET', '/dashboard/api/auth/status', { ...OURS, cookie });
    expect(await waiting.json()).toMatchObject({ state: 'pending', requestId });

    await store.approveRequest(requestId);
    // A same-origin GET sends no Origin.
    const res = await send('GET', '/dashboard/api/auth/status', {
      'sec-fetch-site': 'same-origin',
      cookie,
    });
    expect(await res.json()).toEqual({ state: 'authenticated' });
    const [session, ...more] = keeps(res);
    expect(more).toEqual([]);
    expect(session).toMatch(/^__Host-dash_session=/);
    for (const c of [pending!, session!, ...drops(res)]) {
      expect(c).toMatch(/; Secure/);
      expect(c).toMatch(/; Path=\/(;|$)/);
      expect(c).toMatch(/; HttpOnly/);
      expect(c).not.toMatch(/Domain/i);
    }
  });

  it('keeps someone with the old session cookie signed in, and moves them to the new one', async () => {
    const { id, cookie } = await signedIn('dash_session');
    await t.db
      .update(dashboardSessions)
      .set({ expiresAt: new Date(Date.now() + 3_600_000) })
      .where(eq(dashboardSessions.id, id));
    const res = await send('GET', '/dashboard/api/auth/status', { ...OURS, cookie });
    expect(await res.json()).toEqual({ state: 'authenticated' });
    const [moved, ...more] = keeps(res);
    expect(more).toEqual([]);
    expect(moved).toMatch(/^__Host-dash_session=/);
    // For as long as the session has left, not a fresh week.
    expect(Number(/Max-Age=(\d+)/.exec(moved!)![1])).toBeLessThanOrEqual(3600);
    expect(drops(res).map((c) => c.split('=')[0])).toEqual(['dash_session']);

    const next = await send('GET', '/dashboard/api/auth/status', {
      ...OURS,
      cookie: moved!.split(';')[0]!,
    });
    expect(await next.json()).toEqual({ state: 'authenticated' });
    expect(next.headers.getSetCookie()).toEqual([]);
  });

  it('signs out someone still on the old cookie for good', async () => {
    const { id, cookie } = await signedIn('dash_session');
    const res = await send('POST', '/dashboard/api/auth/logout', { ...OURS, cookie });
    expect(res.status).toBe(200);
    expect(keeps(res)).toEqual([]);
    expect(await sessionValid(id)).toBe(false);
  });

  it('ignores a planted old-name cookie beside the real one', async () => {
    const { cookie } = await signedIn();
    const res = await send('GET', '/dashboard/api/auth/status', {
      ...OURS,
      cookie: `dash_session=junk; ${cookie}`,
    });
    expect(await res.json()).toEqual({ state: 'authenticated' });
  });

  it('honors an old pending cookie from before the update, but not one planted since', async () => {
    const row = await store.createRequest('Mac/Safari');
    const status = () =>
      send('GET', '/dashboard/api/auth/status', { ...OURS, cookie: `dash_pending=${row.id}` });
    // An app could plant its own request here and wait for the owner to approve it.
    expect(await (await status()).json()).toEqual({ state: 'anonymous' });
    await t.db
      .update(accessRequests)
      .set({ createdAt: new Date(Date.now() - 300_000) })
      .where(eq(accessRequests.id, row.id));
    const res = await status();
    expect(await res.json()).toMatchObject({ state: 'pending', requestId: row.id });
    expect(keeps(res)[0]).toMatch(/^__Host-dash_pending=/);
  });

  it('works over plain http on this machine', async () => {
    const local = 'http://localhost:8789';
    const res = await send('POST', '/dashboard/api/auth/request', { origin: local }, local);
    expect(res.status).toBe(200);
    expect(keeps(res)[0]).toMatch(/^dash_pending=/);
    expect(keeps(res)[0]).not.toMatch(/Secure/);
    const { cookie } = await signedIn('dash_session');
    const status = await send('GET', '/dashboard/api/auth/status', { cookie }, local);
    expect(await status.json()).toEqual({ state: 'authenticated' });
    expect(status.headers.getSetCookie()).toEqual([]);
  });

  it('asks nothing of a GET when the dashboard is open for development', async () => {
    vi.stubEnv('DASHBOARD_SESSION_SECRET', undefined);
    vi.stubEnv('DASHBOARD_DEV_OPEN', '1');
    const res = await send('GET', '/dashboard/api/auth/status', {}, 'http://192.168.1.20:8789');
    expect(await res.json()).toEqual({ state: 'open' });
  });
});

describe('the job queue’s own address', () => {
  const ask = async (url: string, headers: Record<string, string> = {}) => {
    let reached = false;
    const res = await guard(new Request(url, { method: 'POST', headers }), () => {
      reached = true;
      return new Response('ran');
    });
    return [res.status, reached];
  };
  const step = '/.well-known/workflow/v1/step';

  it('answers on this machine and nowhere else', async () => {
    expect(await ask(`http://localhost:8789${step}`)).toEqual([200, true]);
    expect(await ask(`https://snny.ai${step}`)).toEqual([404, false]);
    expect(await ask(`http://192.168.1.5:8789${step}`)).toEqual([404, false]);
    expect(await ask(`http://localhost:8789${step}`, { 'cf-ray': 'x' })).toEqual([404, false]);
  });
});

describe('hosts', () => {
  it.each(['evil.snny.ai', 'EVIL.snny.ai:443', 'evil.snny.ai.', 'a.b.snny.ai', 'www.evil.snny.ai'])(
    'refuses %s, whatever is asked for',
    async (host) => {
      for (const path of ['/', '/health', '/dashboard/api/auth/status', '/webhooks/sendblue'])
        expect((await send('GET', path, { host })).status, path).toBe(421);
      expect((await send('POST', '/webhooks/sendblue', { host })).status).toBe(421);
      expect(webhooks).toEqual([]);
    },
  );

  it.each(['snny.ai', 'www.snny.ai', 'localhost:8789', '127.0.0.1:8789', 'notsnny.ai'])(
    'serves %s',
    async (host) => {
      expect((await send('GET', '/health', { host })).status).toBe(200);
    },
  );
});

describe('framing and reading across origins', () => {
  it('no page can be framed, whoever asks and whatever the answer', async () => {
    const pages = [
      await send('GET', '/'),
      await send('GET', '/dashboard/api/auth/approve?rid=x&secret=y'),
      await send('GET', '/dashboard/api/people'),
      await send('GET', '/nowhere'),
      await send('POST', '/dashboard/api/auth/logout', EVIL),
    ];
    for (const res of pages)
      expect(res.headers.get('content-security-policy')).toBe("frame-ancestors 'none'");
  });

  it('a subdomain is never allowed to read, even if something behind us says so', async () => {
    const preflight = { ...EVIL, 'access-control-request-method': 'POST' };
    for (const res of [
      await send('GET', '/open', EVIL),
      await send('GET', '/dashboard/api/auth/status', EVIL),
      await send('OPTIONS', '/dashboard/api/auth/logout', preflight),
    ])
      expect([...res.headers.keys()].filter((h) => h.startsWith('access-control'))).toEqual([]);
  });

  it('a proxied answer, whose headers are read-only, is covered too', async () => {
    const upstream: Server = createServer((_, res) => {
      res.setHeader('access-control-allow-origin', '*');
      res.end('notes');
    });
    await new Promise<void>((done) => upstream.listen(0, '127.0.0.1', done));
    const { port } = upstream.address() as { port: number };
    const proxy = { fetch: () => fetch(`http://127.0.0.1:${port}/`) };
    guardPlugin(proxy);
    const res = await (proxy.fetch as typeof app.fetch)(new Request('https://snny.ai/x'));
    upstream.close();
    expect(await res.text()).toBe('notes');
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
    expect(res.headers.get('content-security-policy')).toBe("frame-ancestors 'none'");
  });
});

describe('scripts/setup-snny-tunnel.sh', () => {
  const script = readFileSync(join(process.cwd(), 'scripts', 'setup-snny-tunnel.sh'), 'utf8');

  it('sends members’ names to the boxes service, after Sunny’s own', () => {
    const rules = [...script.matchAll(/- hostname: "(.*)"\n\s+service: (\S+)/g)].map((m) => [
      m[1],
      m[2],
    ]);
    expect(rules).toEqual([
      ['${DOMAIN}', 'http://localhost:${LOCAL_PORT}'],
      ['www.${DOMAIN}', 'http://localhost:${LOCAL_PORT}'],
      ['*.${DOMAIN}', 'http://127.0.0.1:${BOXES_PORT}'],
    ]);
  });
});
