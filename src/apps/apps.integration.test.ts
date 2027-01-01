import { afterEach, beforeEach, expect, it } from 'vitest';
import { createTestDb, type TestDb } from '../../tests/db.js';
import { execAppList, execAppWrite } from '../agent/tools/apps.js';
import type { SunnyConfig } from '../config/index.js';
import { appUrl, listApps } from './index.js';

const config = {
  owner: { name: 'Devon', identities: ['+15550000001'] },
  family: [{ name: 'Kate', identities: ['+1 (555) 000-0002'] }],
} as SunnyConfig;
const leo = { name: 'Leo', url: 'https://leo.example', emoji: '👶', notes: 'Code: ~/projects/leo' };

let tdb: TestDb;
let deps: Parameters<typeof execAppWrite>[0];
beforeEach(async () => {
  tdb = await createTestDb();
  deps = { config, db: tdb.db };
});
afterEach(() => tdb.teardown());

const idOf = (result: string) => /\[([0-9a-f]{8})\]/.exec(result)![1]!;

it('adds, reads, changes and removes an app', async () => {
  const id = idOf(await execAppWrite(deps, 'Devon', leo));
  expect(await execAppList(deps, 'Devon', {})).not.toContain('~/projects/leo');
  expect(await execAppList(deps, 'Devon', { id })).toContain('~/projects/leo');
  expect(await execAppWrite(deps, 'Devon', { id, description: 'His computer' })).toMatch(
    /^Updated/,
  );
  const [app] = await listApps(tdb.db, 'owner');
  expect(app).toMatchObject({ ...leo, url: 'https://leo.example/', description: 'His computer' });
  expect(await execAppWrite(deps, 'Devon', { id, remove: true })).toContain('still up');
  expect(await execAppList(deps, 'Devon', {})).toBe('(no apps yet)');
});

it('lists an address once, however it is written', async () => {
  const id = idOf(await execAppWrite(deps, 'Devon', leo));
  expect(await execAppWrite(deps, 'Devon', { name: 'Again', url: 'HTTPS://LEO.example/' })).toMatch(
    /^NOT SAVED/,
  );
  expect(await execAppWrite(deps, 'Devon', { id, url: leo.url })).toMatch(/^Updated/);
});

it('keeps each person’s apps to themselves', async () => {
  const id = idOf(await execAppWrite(deps, 'Devon', leo));
  expect(await execAppList(deps, 'Kate', {})).toBe('(no apps yet)');
  expect(await execAppList(deps, 'Kate', { id })).toMatch(/^ERROR/);
  expect(await execAppWrite(deps, 'Kate', { id, remove: true })).toMatch(/^ERROR/);
  expect(await execAppWrite(deps, 'Stranger', leo)).toMatch(/^ERROR/);
  expect(await execAppWrite(deps, 'Kate', leo)).toMatch(/^Added/);
});

it('takes only https addresses', async () => {
  for (const url of ['http://leo.example', 'localhost:3000', 'javascript:alert(1)', ''])
    expect(appUrl(url)).toBeNull();
  expect(appUrl('https://me:secret@leo.example')).toBeNull();
  expect(await execAppWrite(deps, 'Devon', { name: 'x' })).toMatch(/^ERROR/);
});
