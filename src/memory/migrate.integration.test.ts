import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { makeConfig, scopeFor } from '../../tests/factories.js';
import { accountsOf, type Account } from '../accounts/directory.js';
import { stateDir, type SunnyConfig } from '../config/index.js';
import { ensureAccountMemory, loadCore, memoryPaths, memoryRoot, readTopic } from './index.js';
import { sortHash, sortMemory, type SortEntry, type SortTarget } from './migrate.js';

const KATE = '+15550000002';
const NAMES: Record<string, SortTarget> = {
  devon: 'account:owner',
  kate: `account:${KATE}`,
  family: 'family:fam_home',
};

/** All invented. */
const FILES: Record<string, string> = {
  'USER.md': '# Devon\n\n- Likes chess\n- The dog is Biscuit\n',
  'SUNNY.md': '# Notes\n\n- Be brief\n- Kate prefers mornings\n',
  'people/15550000002.md': '# Kate\n- Plays cello\n',
  'INDEX.md':
    '# INDEX\n- poker: his poker nights\n- garden: what grows where\n- printer: how to fix it\n- Ask before booking\n',
  'topics/poker.md': 'Poker on Fridays\n',
  'topics/garden.md': 'Tomatoes\nKate waters it\nBoth can read this\n',
  'topics/printer.md': 'Turn it off and on\n',
};
const SCHEDULE = '---\ncron: "0 8 * * *"\naudience: person:Kate\n---\nSay good morning.\n';

let config: SunnyConfig;
let root: string;
const put = (file: string, body: string) => {
  const path = join(file.startsWith('schedules/') ? stateDir(config.runtimeDir) : root, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
};
const entry = (file: string, to: string, splits?: SortEntry['splits']): SortEntry => ({
  file,
  sha256: sortHash(file, FILES[file] ?? SCHEDULE),
  to,
  splits,
});
const approved = (): SortEntry[] => [
  entry('USER.md', 'split', [
    { to: 'devon', lines: '1-3' },
    { to: 'family', lines: '4' },
  ]),
  entry('SUNNY.md', 'split', [
    { to: 'sunny', lines: '1-3' },
    { to: 'kate', lines: '4' },
  ]),
  entry('people/15550000002.md', 'kate'),
  entry('INDEX.md', 'split', [{ to: 'devon', lines: '1-5' }]),
  entry('topics/poker.md', 'devon'),
  entry('topics/garden.md', 'split', [
    { to: 'family', lines: '1,3' },
    { to: 'kate', lines: '2-3' },
  ]),
  entry('topics/printer.md', 'sunny'),
  entry('schedules/morning.md', 'kate'),
];
const snapshot = () =>
  Object.fromEntries(
    readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((f) => f.isFile())
      .map((f) => join(f.parentPath, f.name))
      .map((f) => [f, readFileSync(f, 'utf8')]),
  );

beforeEach(() => {
  config = makeConfig({
    owner: { name: 'Devon', identities: ['+15550000001'] },
    family: [{ name: 'Kate', identities: [KATE] }],
  });
  root = memoryRoot(config.runtimeDir);
  for (const [file, body] of Object.entries(FILES)) put(file, body);
  put('schedules/morning.md', SCHEDULE);
});

describe('sorting the memory from before accounts', () => {
  const core = (who: string) => loadCore(memoryPaths(config, scopeFor(config, who)));
  const topic = (who: string, name: string) =>
    readTopic(memoryPaths(config, scopeFor(config, who)), name);
  const family = (file: string) => readFileSync(join(root, 'families/fam-home', file), 'utf8');

  it('gives each person theirs, and leaves every original as it was', async () => {
    const before = snapshot();
    await sortMemory(config, approved(), NAMES);
    expect(snapshot()).toMatchObject(before);

    expect(core('owner').user).toContain('chess');
    expect(core('owner').user).not.toMatch(/Biscuit|cello/);
    expect(core('Kate').user).toContain('cello');
    expect(core('Kate').user).toContain('Kate prefers mornings');
    expect(core('Kate').user).not.toContain('chess');
    expect(family('topics/general.md')).toContain('Biscuit');

    // Shared by owners, both reading the same.
    expect(core('owner').sunny).toContain('Be brief');
    expect(core('Kate').sunny).toBe(core('owner').sunny);
    for (const who of ['owner', 'Kate']) expect(topic(who, 'printer')).toContain('off and on');

    // A line may go to two places; the rest of a split file goes to one.
    expect(family('topics/garden.md')).toBe('Tomatoes\nBoth can read this\n');
    expect(topic('Kate', 'garden')).toBe('Kate waters it\nBoth can read this\n');
    expect(topic('owner', 'garden')).toBeNull();
    expect(topic('Kate', 'poker')).toBeNull();
  });

  it('rebuilds each INDEX from what went there', async () => {
    await sortMemory(config, approved(), NAMES);
    const devon = core('owner');
    expect(devon.index).toContain('- poker: his poker nights');
    expect(devon.index).toContain('Ask before booking');
    expect(devon.index).not.toMatch(/garden|printer/);
    expect(devon.shared).toContain('- printer: how to fix it');
    // The old line described the whole file, so a part of it isn't called that.
    expect(core('Kate').index).toMatch(/- garden: \(stub/);
    expect(core('Kate').index).not.toMatch(/poker|what grows/);
    expect(family('INDEX.md')).toMatch(/- general:[^]*- garden: what grows where/);
  });

  it('keeps INDEX lines that only mention a topic', async () => {
    const index = `${FILES['INDEX.md']}- heartbeat — (skill) looks at the printer and the garden\n`;
    put('INDEX.md', index);
    const list = approved().map((e) =>
      e.file === 'INDEX.md'
        ? { ...e, sha256: sortHash('INDEX.md', index), splits: [{ to: 'devon', lines: '1-6' }] }
        : e,
    );
    await sortMemory(config, list, NAMES);
    expect(core('owner').index).toContain('- heartbeat — (skill) looks at the printer');
  });

  it('only names the account of a schedule, which stays where it is', async () => {
    await sortMemory(config, approved(), NAMES);
    const path = join(stateDir(config.runtimeDir), 'schedules/morning.md');
    const named = SCHEDULE.replace('---\n', `---\naccount: "${KATE}"\n`);
    expect(readFileSync(path, 'utf8')).toBe(named);
    // The cutover may have named it already, before this runs. Its hash doesn't count that.
    expect(sortHash('schedules/morning.md', named)).toBe(approved().at(-1)!.sha256);
  });

  it.each([
    ['a file that changed', () => put('USER.md', 'new\n'), approved, /changed since/],
    [
      'a file that is gone',
      () => {},
      () => [...approved(), entry('topics/gone.md', 'devon')],
      /no file/,
    ],
    [
      'a file that is not listed',
      () => put('topics/new.md', 'x\n'),
      approved,
      /not in the list: topics\/new/,
    ],
    [
      'a line nobody gets',
      () => {},
      () =>
        approved().map((e) =>
          e.file === 'USER.md' ? { ...e, splits: [{ to: 'devon', lines: '1-3' }] } : e,
        ),
      /USER\.md leaves out lines 4/,
    ],
    [
      'lines that are not there',
      () => {},
      () =>
        approved().map((e) =>
          e.file === 'USER.md' ? { ...e, splits: [{ to: 'devon', lines: '1-99' }] } : e,
        ),
      /no lines '1-99'/,
    ],
    [
      'someone with no account',
      () => {},
      () => [{ ...approved()[2]!, to: 'stranger' }, ...approved().filter((_, i) => i !== 2)],
      /not an account/,
    ],
    [
      'a path outside memory',
      () => {},
      () => [...approved(), entry('../../secret.md', 'devon')],
      /no file/,
    ],
    [
      'a schedule for a family',
      () => {},
      () => [...approved().slice(0, -1), entry('schedules/morning.md', 'family')],
      /one account/,
    ],
  ])('refuses %s, and writes nothing', async (_what, change, list, error) => {
    change();
    const before = snapshot();
    await expect(sortMemory(config, list(), NAMES)).rejects.toThrow(error);
    expect(snapshot()).toEqual(before);
  });

  it('can be looked at first, left unfinished, and run only once', async () => {
    const before = snapshot();
    const { written } = await sortMemory(config, approved(), NAMES, { dryRun: true });
    expect(written.map((w) => w.file)).toContain('memory/accounts/owner/USER.md');
    expect(snapshot()).toEqual(before);

    await sortMemory(config, approved(), NAMES);
    const done = snapshot();
    await expect(sortMemory(config, approved(), NAMES)).rejects.toThrow(/already sorted/);
    // As if it had stopped just before the end: owners still read the old files, and a second
    // try adds nothing twice.
    const marker = join(root, 'accounts/SORTED.json');
    const { rmSync } = await import('node:fs');
    rmSync(marker);
    expect(core('owner').user).toBe(FILES['USER.md']);
    await sortMemory(config, approved(), NAMES);
    const again = snapshot();
    delete done[marker];
    delete again[marker];
    expect(again).toEqual(done);
  });

  it('members never see any of it, before or after', async () => {
    const ada: Account = {
      id: 'acc_ada',
      name: 'Ada',
      role: 'member',
      timezone: 'UTC',
      identities: ['+15550000003'],
    };
    accountsOf(config).replace([...accountsOf(config).all(), ada], []);
    accountsOf(config).replace(accountsOf(config).all(), [
      { id: 'fam_home', name: 'Home', memberIds: ['owner', KATE] },
    ]);
    await ensureAccountMemory(config, ada);
    const check = () => {
      const paths = memoryPaths(config, { kind: 'account', account: ada });
      const seen = JSON.stringify(loadCore(paths));
      expect(seen).not.toMatch(/chess|cello|Be brief|poker|printer/);
      for (const name of ['poker', 'garden', 'printer', 'owners:printer'])
        expect(readTopic(paths, name)).toBeNull();
    };
    check();
    await sortMemory(config, approved(), NAMES);
    check();
    expect(existsSync(join(root, 'accounts/acc-ada/USER.md'))).toBe(true);
  });
});
