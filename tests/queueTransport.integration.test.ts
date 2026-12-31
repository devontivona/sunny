import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { Agent, fetch } from 'undici';
import { withoutWorkflowTimeouts } from '../src/workflow/queueTransport.js';

/** The queue waits on a step's response; undici gives up after its header timeout (5 minutes in
 *  production, shortened here). */
let server: Server;
let base: string;
const short = new Agent({ headersTimeout: 200 });

beforeEach(async () => {
  server = createServer((_req, res) => setTimeout(() => res.end('ok'), 2_500));
  await new Promise<void>((r) => server.listen(0, () => r()));
  base = `http://localhost:${(server.address() as AddressInfo).port}`;
});
afterEach(() => new Promise((r) => server.close(r)));

it('waits for a slow workflow step, and still times out every other request', async () => {
  const dispatcher = withoutWorkflowTimeouts(short);
  const step = '/.well-known/workflow/v1/step';
  const [before, other, after] = await Promise.allSettled([
    fetch(base + step, { dispatcher: short }), // the bug
    fetch(`${base}/elsewhere`, { dispatcher }),
    fetch(base + step, { dispatcher }).then((r) => r.text()),
  ]);
  expect(before.status).toBe('rejected');
  expect(other.status).toBe('rejected');
  expect(after).toEqual({ status: 'fulfilled', value: 'ok' });
});
