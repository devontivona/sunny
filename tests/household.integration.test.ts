import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  accountsOf,
  initAccounts,
  refreshAccounts,
  signUp,
  type Account,
} from '../src/accounts/index.js';
import { assembleTurnInstructions, promptInputs } from '../src/agent/instructions.js';
import { execMemoryWrite, execReadTopic } from '../src/agent/tools/memory.js';
import { lintIndexFromDisk } from '../src/cli/memory.js';
import { stateDir, type SunnyConfig } from '../src/config/index.js';
import { familyMembers } from '../src/db/schema.js';
import { familiesNote } from '../src/families/note.js';
import { runCutover } from '../src/memory/cutover.js';
import { familyMemoryDir } from '../src/memory/index.js';
import { createTestDb, type TestDb } from './db.js';
import { makeConfig } from './factories.js';

/**
 * Home after the one-time sort: most of what Devon and Kate's Sunny knew moves there, so they have
 * to go on finding it and keeping it up to date. Sorted by the real `runCutover`. All invented.
 */

const DEVON = '+15550000001';
const KATE = '+15550000002';
const HOME = 'fam_home';
const LIST = [
  {
    file: 'USER.md',
    to: 'split',
    splits: [
      { to: 'devon', lines: '1,3' },
      { to: 'family', lines: '2' },
    ],
  },
  { file: 'SUNNY.md', to: 'sunny' },
  { file: 'people/15550000002.md', to: 'kate' },
  { file: 'INDEX.md', to: 'family' },
  { file: 'topics/house.md', to: 'family' },
  {
    file: 'topics/nap-times.md',
    to: 'split',
    splits: [
      { to: 'kate', lines: '1' },
      { to: 'family', lines: '2-4' },
    ],
  },
  {
    file: 'topics/loops.md',
    to: 'split',
    splits: [
      { to: 'devon', lines: '1' },
      { to: 'family', lines: '2' },
      { to: 'sunny', lines: '3' },
    ],
  },
];

let t: TestDb;
let config: SunnyConfig;
const who = (phone: string): Account => accountsOf(config).byIdentity(phone)!;
const scope = (phone: string) => ({ kind: 'account' as const, account: who(phone) });
const group = () => ({
  kind: 'group' as const,
  threadId: 'sendblue:x:g:y',
  accountIds: [who(DEVON).id, who(KATE).id],
});
const home = (file: string) => {
  const path = join(familyMemoryDir(config.runtimeDir, HOME), file);
  return existsSync(path) ? readFileSync(path, 'utf8') : null;
};
const read = (phone: string, name: string) => execReadTopic(config, scope(phone), name);
const write = (
  phone: string,
  file: string,
  rest: { action?: 'add' | 'replace' | 'remove'; content?: string; target?: string },
  attended = false,
) => execMemoryWrite(config, scope(phone), { file, action: 'add', ...rest }, attended);
async function letIn(phone: string): Promise<void> {
  const { account } = await signUp(t.db, config, { identity: phone, name: 'Ada' });
  await t.db.insert(familyMembers).values({ familyId: HOME, accountId: account.id });
  await refreshAccounts(t.db, config);
}

beforeEach(async () => {
  t = await createTestDb();
  config = makeConfig({
    owner: { name: 'Devon', identities: [DEVON] },
    family: [{ name: 'Kate', identities: [KATE] }],
  });
  await initAccounts(t.db, config);
  const state = stateDir(config.runtimeDir);
  const files = {
    'USER.md': '# Devon\nThe dog is Biscuit\nLikes chess\n',
    'SUNNY.md': 'Be brief\n',
    'INDEX.md':
      '# INDEX\n- house — boiler and paint\n- nap-times: when the baby sleeps\n- loops: open things\n',
    'people/15550000002.md': 'Plays cello\n',
    'topics/house.md': 'Boiler: Vega 30\n| Room | Paint |\n| Hall | Fern |\n',
    'topics/nap-times.md': 'kate finds evenings hard\nnap 9:30\nnap 13:00\nbed 19:00\n',
    'topics/loops.md': 'renew chess club\nfix the gate\nrotate the logs\n',
  };
  for (const [file, body] of Object.entries(files)) {
    mkdirSync(dirname(join(state, 'memory', file)), { recursive: true });
    writeFileSync(join(state, 'memory', file), body);
  }
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', ...args], {
      cwd: state,
      encoding: 'utf8',
    }).trim();
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'base');
  await runCutover(config, LIST, git('rev-parse', 'HEAD'));
});
afterEach(() => t.teardown());

describe('finding what moved to Home', () => {
  it('its index is always there for both, and for their group chat, but not the notes', async () => {
    for (const s of [scope(DEVON), scope(KATE), group()]) {
      const note = familiesNote(config, s)!;
      for (const line of ['house — boiler and paint', 'nap-times: when the baby sleeps', 'general'])
        expect(note).toContain(`| - ${line}`);
      expect(note).not.toMatch(/Vega|9:30|Biscuit/);
      const system = JSON.stringify(
        assembleTurnInstructions(config, await promptInputs(t.db, config, s)),
      );
      expect(system).toContain('family:fam_home/');
      expect(system).not.toMatch(/boiler and paint/);
    }
  });

  it('is never cut short, however long the index', async () => {
    const lines = Array.from({ length: 200 }, (_, i) => `- trip-${i}: ${'somewhere '.repeat(5)}`);
    writeFileSync(
      join(familyMemoryDir(config.runtimeDir, HOME), 'INDEX.md'),
      `${lines.join('\n')}\n`,
    );
    expect(familiesNote(config, scope(DEVON))).toContain('| - trip-199:');
  });

  it('a topic by its plain name, whichever memory it is in', () => {
    for (const phone of [DEVON, KATE]) {
      expect(read(phone, 'house')).toContain('| Boiler: Vega 30');
      expect(read(phone, 'general')).toContain('Biscuit');
    }
    expect(execReadTopic(config, group(), 'house')).toContain('Vega');
  });

  it('a topic in several places comes back whole, each part labelled', () => {
    const kates = read(KATE, 'topic:nap-times');
    expect(kates).toMatch(/^"nap-times" is in 2 places/);
    expect(kates).toMatch(
      /=== topic:nap-times ===\nkate finds evenings hard\n\n=== family:fam_home\/nap-times ===\n\[The note .*\n\| nap 9:30/,
    );
    const devons = read(DEVON, 'nap-times');
    expect(devons).toContain('| nap 9:30');
    expect(devons).not.toMatch(/evenings|places/);

    const loops = read(DEVON, 'loops');
    const at = ['=== topic:loops', 'renew', '=== owners:loops', 'rotate', '=== family:', 'gate'];
    expect(at.map((s) => loops.indexOf(s))).toEqual(
      at.map((s) => loops.indexOf(s)).sort((a, b) => a - b),
    );
    expect(loops).toContain('is in 3 places');
    expect(read(KATE, 'loops')).not.toContain('chess');
    // One of them can still be asked for.
    expect(read(DEVON, 'owners:loops')).toBe('rotate the logs\n');
    expect(read(DEVON, 'family:loops')).not.toMatch(/renew|rotate/);
  });
});

describe('keeping it up to date', () => {
  it.each([true, false])(
    'either owner changes a fact where it is (someone there: %s)',
    async (a) => {
      const swap = { action: 'replace', target: '| nap 9:30', content: '| nap 10:00' } as const;
      expect(await write(KATE, 'family:fam_home/nap-times', swap, a)).toMatch(/^ok/);
      expect(home('topics/nap-times.md')).toBe('nap 10:00\nnap 13:00\nbed 19:00\n');
      expect(read(DEVON, 'nap-times')).toContain('nap 10:00');
      // New ones too, listed in its index and with no name put on them.
      expect(await write(DEVON, 'family:lake-trip', { content: 'June, by car' }, a)).toMatch(/^ok/);
      expect(home('topics/lake-trip.md')).toBe('June, by car\n');
      expect(familiesNote(config, scope(KATE))).toContain('| - lake-trip: (stub');
    },
  );

  it('never as a private copy', async () => {
    const refused = await write(DEVON, 'topic:house', { content: 'Boiler: replaced' }, true);
    expect(refused).toMatch(/^ERROR: .*family:fam_home\/house/);
    expect(read(DEVON, 'house')).not.toContain('replaced');
    // Kate has a part of her own: what is in the other part is pointed to, hers is hers.
    const swap = { action: 'replace', target: 'nap 13:00', content: 'nap 14:00' } as const;
    expect(await write(KATE, 'topic:nap-times', swap)).toMatch(/^ERROR: .*fam_home\/nap-times/);
    expect(await write(KATE, 'topic:nap-times', { content: 'try the earlier walk' })).toMatch(
      /^ok.*family:fam_home\/nap-times exists too/,
    );
    expect(home('topics/nap-times.md')).not.toContain('walk');
    expect(read(DEVON, 'nap-times')).not.toContain('walk');
    // A surprise can still be kept, under a name of its own.
    expect(await write(DEVON, 'topic:kate-birthday', { content: 'a boat' })).toMatch(/^ok/);
    expect(read(KATE, 'kate-birthday')).toContain('no topic doc');
  });

  it('tables in it survive being read and written back', async () => {
    const row = { action: 'replace', target: '| | Hall | Fern |', content: '| | Hall | Sage |' };
    expect(await write(DEVON, 'family:house', row as never)).toMatch(/^ok/);
    expect(await write(DEVON, 'family:house', { content: '| Loft | Chalk |' })).toMatch(/^ok/);
    const bare = { action: 'replace', target: '| Loft | Chalk |', content: '| Loft | Bone |' };
    expect(await write(DEVON, 'family:house', bare as never)).toMatch(/^ok/);
    expect(home('topics/house.md')).toBe(
      'Boiler: Vega 30\n| Room | Paint |\n| Hall | Sage |\n| Loft | Bone |\n',
    );
  });

  it('its index is checked and can be mended like one’s own', async () => {
    writeFileSync(join(familyMemoryDir(config.runtimeDir, HOME), 'topics/attic.md'), 'boxes\n');
    await write(KATE, 'family:lake-trip', { content: 'June' });
    const lint = lintIndexFromDisk(config, scope(DEVON));
    expect(lint.missingFromIndex).toContain('family:fam_home/attic');
    expect(lint.stubLines).toContain('family:fam_home/lake-trip');
    const line = { content: '- attic: what is stored up there' };
    expect(await write(DEVON, 'family:fam_home/INDEX', line)).toMatch(/^ok/);
    expect(lintIndexFromDisk(config, scope(KATE)).missingFromIndex).toEqual([]);
  });
});

describe('once someone else is in Home', () => {
  it('nothing goes there unless asked for', async () => {
    await letIn('+15550000003');
    expect(await write(DEVON, 'family:fam_home/house', { content: 'x' })).toMatch(/^ERROR: only/);
    expect(await write(DEVON, 'topic:house', { content: 'Boiler: replaced' })).toMatch(/^ok/);
    expect(await write(DEVON, 'family:fam_home/house', { content: 'x' }, true)).toMatch(/^ok/);
    const system = assembleTurnInstructions(config, await promptInputs(t.db, config, scope(DEVON)));
    expect(JSON.stringify(system)).not.toContain("owners' household");
    expect(familiesNote(config, group())).toBeNull();
    expect(execReadTopic(config, group(), 'house')).not.toContain('Vega');
    expect(read(DEVON, 'house')).toContain('Vega'); // still in it, so still theirs to read
  });
});
