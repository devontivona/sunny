import { mockEvent } from 'nitro/h3';
import { afterEach, expect, it, vi } from 'vitest';
import { createTestDb, type TestDb } from './db.js';
import { makeConfig } from './factories.js';
import { signSession } from '../src/dashboard/auth/session.js';
import { appDevices } from '../src/db/schema.js';
import handler from '../server/routes/mobile/api/[...].js';

const RUNTIME_KEY = Symbol.for('sunny.runtime');
let t: TestDb;
afterEach(async () => {
  delete (globalThis as Record<symbol, unknown>)[RUNTIME_KEY];
  vi.unstubAllEnvs();
  await t.teardown();
});

/** It used to save the task and then fail, before telling Sunny about it. */
it('a task written down in the app is saved and passed on to Sunny', async () => {
  t = await createTestDb();
  vi.stubEnv('DASHBOARD_SESSION_SECRET', 'test-session-secret');
  const app = { tap: vi.fn(async () => {}), tasksChanged: vi.fn() };
  (globalThis as Record<symbol, unknown>)[RUNTIME_KEY] = Promise.resolve({
    db: t.db,
    config: makeConfig(),
    gateway: { driverFor: () => app },
  });
  const [device] = await t.db.insert(appDevices).values({ deviceHint: 'iPhone' }).returning();
  const token = signSession(device!.id, 'test-session-secret:app');
  const reply: unknown = await handler(
    mockEvent('http://localhost/mobile/api/tasks', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ title: 'Book the dentist' }),
    }),
  );
  expect(reply).toMatchObject({ task: { title: 'Book the dentist' } });
  expect(app.tap).toHaveBeenCalledOnce();
});
