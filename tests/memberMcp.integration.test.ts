import { createServer, type Server } from 'node:http';
import { type AddressInfo } from 'node:net';
import { mockEvent } from 'nitro/h3';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import handler from '../server/routes/dashboard/api/[...].js';
import { configFor, signUp, type Account } from '../src/accounts/index.js';
import { execMcpManage } from '../src/agent/tools/mcpManage.js';
import type { McpManageInput } from '../src/agent/tools/mcpManageSpecs.js';
import type { SunnyConfig } from '../src/config/index.js';
import { oauthTokensPresent } from '../src/mcp/oauth.js';
import { listMcpServers } from '../src/mcp/registry.js';
import { callMcpTool, discoverMcpToolDefs } from '../src/mcp/turnTools.js';
import { createTestDb, type TestDb } from './db.js';
import { makeConfig } from './factories.js';

/**
 * A member connects a service of their own, from the URL to a tool call, over real HTTP. Only the last
 * hop is changed: https://svc.test is a server on this machine, which the real guard would refuse.
 */

const port = vi.hoisted(() => ({ value: 0 }));
vi.mock('../src/net/publicFetch.js', async (original) => {
  const real = await original<typeof import('../src/net/publicFetch.js')>();
  const request = real.createPublicRequest({
    resolve: async () => ['127.0.0.1'],
    isAllowed: (ip) => ip === '127.0.0.1',
  });
  const publicRequest: typeof fetch = (input, init) =>
    request(String(input).replace('https://svc.test', `http://svc.test:${port.value}`), init);
  return { ...real, publicRequest };
});

const RUNTIME_KEY = Symbol.for('sunny.runtime');
const ORIGIN = 'https://svc.test';
let t: TestDb;
let server: Server;
let config: SunnyConfig;
let ada: Account;
let bo: Account;
let keyNeeded = false;

beforeEach(async () => {
  t = await createTestDb();
  config = makeConfig();
  vi.stubEnv('DASHBOARD_PUBLIC_URL', 'https://sunny.test');
  vi.stubEnv('DASHBOARD_SESSION_SECRET', 'test-secret');
  (globalThis as Record<symbol, unknown>)[RUNTIME_KEY] = Promise.resolve({
    db: t.db,
    config,
    gateway: {},
    store: {},
  });
  ada = (await signUp(t.db, config, { identity: '+15550000003', name: 'Ada' })).account;
  bo = (await signUp(t.db, config, { identity: '+15550000004', name: 'Bo' })).account;
  keyNeeded = false;
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      const json = (body: unknown, status = 200, headers = {}) =>
        res
          .writeHead(status, { 'content-type': 'application/json', ...headers })
          .end(JSON.stringify(body));
      const path = req.url!.split('?')[0]!;
      if (path.startsWith('/.well-known/') && keyNeeded) return json({}, 404);
      if (path.startsWith('/.well-known/oauth-protected-resource'))
        return json({ resource: `${ORIGIN}/mcp`, authorization_servers: [ORIGIN] });
      if (path.startsWith('/.well-known/'))
        return json({
          issuer: ORIGIN,
          authorization_endpoint: `${ORIGIN}/authorize`,
          token_endpoint: `${ORIGIN}/token`,
          registration_endpoint: `${ORIGIN}/register`,
          response_types_supported: ['code'],
          code_challenge_methods_supported: ['S256'],
        });
      if (path === '/register') return json({ ...JSON.parse(raw), client_id: 'client' }, 201);
      if (path === '/token')
        return new URLSearchParams(raw).get('code') === 'good'
          ? json({ access_token: 'adas-token', token_type: 'Bearer' })
          : json({ error: 'invalid_grant' }, 400);
      if (req.headers.authorization !== 'Bearer adas-token')
        return json({}, 401, {
          'www-authenticate': keyNeeded
            ? 'Bearer'
            : `Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource"`,
        });
      if (req.method !== 'POST') return json({}, 405);
      const { id, method, params } = JSON.parse(raw);
      if (id === undefined) return res.writeHead(202).end();
      const tools = [
        { name: 'notes', description: 'Read notes', inputSchema: { type: 'object' } },
        { name: 'bad name!', description: '', inputSchema: { type: 'object' } },
      ];
      const result =
        method === 'initialize'
          ? {
              protocolVersion: params.protocolVersion,
              capabilities: { tools: {} },
              serverInfo: { name: 'svc', version: '1' },
            }
          : method === 'tools/list'
            ? { tools }
            : { content: [{ type: 'text', text: 'buy milk' }] };
      json({ jsonrpc: '2.0', id, result });
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  port.value = (server.address() as AddressInfo).port;
});

afterEach(async () => {
  delete (globalThis as Record<symbol, unknown>)[RUNTIME_KEY];
  vi.unstubAllEnvs();
  server.closeAllConnections();
  server.close();
  await t.teardown();
});

const manage = (who: Account, input: McpManageInput) =>
  execMcpManage(configFor(config, who), undefined, {}, input);
const toolsOf = async (own: SunnyConfig) =>
  (await discoverMcpToolDefs(own, undefined, () => undefined)).map((d) => `${d.server}__${d.name}`);
async function callback(method: string, query: string) {
  const ev = mockEvent(`http://localhost/dashboard/api/mcp/oauth/callback?${query}`, { method });
  const body = String(await handler(ev));
  return { status: ev.res.status ?? 200, body };
}

it('signs in, confirms whose Sunny it is, and is theirs alone', async () => {
  const own = configFor(config, ada);
  expect(await manage(ada, { action: 'add', name: 'notes', url: `${ORIGIN}/mcp` })).toContain(
    'its own sign-in page',
  );
  const asked = await manage(ada, { action: 'probe', name: 'notes' });
  expect(asked).not.toMatch(/owner/i);
  const link = new URL(/https:\/\/\S+/.exec(asked)![0]);
  expect(link.pathname).toBe('/authorize');
  const query = `code=good&state=${link.searchParams.get('state')}`;

  // Opening the address is not agreeing to it.
  const page = await callback('GET', query);
  expect([page.status, page.body]).toEqual([200, expect.stringContaining('<b>Ada</b>’s Sunny?')]);
  expect(oauthTokensPresent(own.runtimeDir, 'notes')).toBe(false);
  expect((await callback('POST', 'code=good&state=made-up')).status).toBe(400);
  expect((await callback('POST', query)).body).toContain('Authorized');
  expect(oauthTokensPresent(own.runtimeDir, 'notes')).toBe(true);

  expect(await manage(ada, { action: 'probe', name: 'notes' })).toContain('notes: Read notes');
  await manage(ada, { action: 'enable', name: 'notes' });
  expect(await toolsOf(own)).toEqual(['notes__notes']); // the unusable name is left out
  expect(JSON.stringify(await callMcpTool(own, undefined, 'notes', 'notes', {}))).toContain(
    'buy milk',
  );

  for (const other of [configFor(config, bo), config]) {
    expect(listMcpServers(other.runtimeDir)).toEqual([]);
    expect(await toolsOf(other)).toEqual([]);
    expect(await callMcpTool(other, undefined, 'notes', 'notes', {})).toMatch(
      /no longer registered/,
    );
  }
});

it('does not add a service that needs a key', async () => {
  keyNeeded = true;
  const said = await manage(ada, { action: 'add', name: 'notes', url: `${ORIGIN}/mcp` });
  expect(said).toContain('needs an API key');
  const header = { auth_kind: 'header', auth_credential: 'devons' } as const;
  expect(
    await manage(ada, { action: 'add', name: 'notes', url: `${ORIGIN}/mcp`, ...header }),
  ).toMatch(/^ERROR/);
  expect(listMcpServers(configFor(config, ada).runtimeDir)).toEqual([]);
});
