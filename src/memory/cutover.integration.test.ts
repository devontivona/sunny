import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { makeConfig, scopeFor } from '../../tests/factories.js';
import { stateDir, type SunnyConfig } from '../config/index.js';
import { cutoverSummary, runCutover, undoCutover } from './cutover.js';
import { loadCore, memoryPaths, readTopic } from './index.js';

/** The list was approved against an older commit than the files it is used on. All invented. */

const KATE = '+15550000002';
const LIST = [
  {
    file: 'USER.md',
    to: 'split',
    splits: [
      { to: 'devon', lines: '1,3' },
      { to: 'family', lines: '2' },
    ],
  },
  { file: 'SUNNY.md', to: 'sunny', splits: [] },
  { file: 'people/15550000002.md', to: 'kate' },
  { file: 'INDEX.md', to: 'split', splits: [{ to: 'devon', lines: '1-3' }] },
  {
    file: 'topics/garden.md',
    to: 'split',
    splits: [
      { to: 'kate', lines: '1-3' },
      { to: 'family', lines: '4' },
      { to: 'sunny', lines: '5-6' },
    ],
  },
  { file: 'schedules/morning.md', to: 'kate' },
];

let config: SunnyConfig;
let state: string;
let base: string;
const git = (...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', ...args], {
    cwd: state,
    encoding: 'utf8',
  }).trim();
const put = (file: string, body: string) => {
  mkdirSync(dirname(join(state, file)), { recursive: true });
  writeFileSync(join(state, file), body);
};
const snapshot = () =>
  Object.fromEntries(
    readdirSync(state, { recursive: true, withFileTypes: true })
      .filter((f) => f.isFile() && !f.parentPath.includes('/.git'))
      .map((f) => join(f.parentPath, f.name))
      .map((f) => [f.slice(state.length + 1), readFileSync(f, 'utf8')]),
  );
const topic = (who: string, name: string) =>
  readTopic(memoryPaths(config, scopeFor(config, who)), name);
const family = (file: string) =>
  readFileSync(join(state, 'memory/families/fam-home', file), 'utf8');

beforeEach(() => {
  config = makeConfig({
    owner: { name: 'Devon', identities: ['+15550000001'] },
    family: [{ name: 'Kate', identities: [KATE] }],
  });
  state = stateDir(config.runtimeDir);
  put('memory/USER.md', '# Devon\nThe dog is Biscuit\nLikes chess\n');
  put('memory/SUNNY.md', 'Be brief\n');
  put('memory/people/15550000002.md', 'Plays cello\n');
  put('memory/INDEX.md', '# INDEX\n- garden — what grows\n- Ask before booking\n');
  put('memory/topics/garden.md', 'k1\nk2\nk3\nf4\ns5\ns6\n');
  put('schedules/morning.md', '---\ncron: "0 8 * * *"\n---\nHi.\n');
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'base');
  base = git('rev-parse', 'HEAD');
});

describe('the one-time sort', () => {
  it('follows lines that moved, and places the ones written since', async () => {
    // A line added at the top, one of Kate's rewritten, one removed, two added at the end.
    put('memory/topics/garden.md', 'new0\nk1\nk2 now\nk3\nf4\ns6\nnew7\nnew8\n');
    put('memory/INDEX.md', '# INDEX\n- garden — what grows\n- Ask before booking\n- shed: tools\n');
    put('memory/topics/shed.md', 'A rake\n');
    const result = await runCutover(config, LIST, base);

    expect(topic('Kate', 'garden')).toBe('k1\nk2 now\nk3\n');
    expect(topic('owner', 'owners:garden')).toBe('new0\ns6\nnew7\nnew8\n');
    expect(family('topics/garden.md')).toBe('f4\n');
    expect(family('topics/shed.md')).toBe('A rake\n');
    expect(family('INDEX.md')).toContain('- shed: tools');
    expect(result.placed).toEqual([
      { file: 'INDEX.md', lines: [4], to: ['family'] },
      { file: 'topics/garden.md', lines: [1, 7, 8], to: ['sunny'] },
      { file: 'topics/garden.md', lines: [3], to: ['kate'] },
      { file: 'topics/shed.md', lines: [1], to: ['family'] },
    ]);
    expect(readFileSync(join(state, 'schedules/morning.md'), 'utf8')).toContain(
      `account: "${KATE}"`,
    );
    const summary = cutoverSummary(result);
    expect(summary).toContain('topics/garden.md 1,7-8 -> sunny');
    expect(summary).not.toMatch(/rake|chess|cello|k2/);
  });

  it('writes nothing on a dry run', async () => {
    const before = snapshot();
    expect((await runCutover(config, LIST, base, { dryRun: true })).backup).toBeNull();
    expect(snapshot()).toEqual(before);
    expect(readdirSync(config.runtimeDir)).not.toContain('backups');
  });

  it('backs everything up first, and can be undone without losing what came after', async () => {
    const before = snapshot();
    const { backup } = await runCutover(config, LIST, base);
    expect(statSync(backup!).mode & 0o777).toBe(0o700);
    expect(readFileSync(join(backup!, 'memory/USER.md'), 'utf8')).toBe(before['memory/USER.md']);
    await expect(runCutover(config, LIST, base)).rejects.toThrow(/already sorted/);

    put('memory/accounts/owner/USER.md', 'Written since\n');
    put('memory/accounts/acc-ada/USER.md', 'A member\n');
    const undone = await undoCutover(config);
    const user = (who: string) => loadCore(memoryPaths(config, scopeFor(config, who))).user;
    expect(user('owner')).toBe(before['memory/USER.md']);
    expect(user('Kate')).toBe('Plays cello\n');
    const after = snapshot();
    const named = after['schedules/morning.md'];
    expect(named).toContain('account:'); // kept: harmless to the old code, needed by the new
    expect(after).toEqual({
      ...before,
      'schedules/morning.md': named,
      'memory/accounts/acc-ada/USER.md': 'A member\n',
    });
    expect(readFileSync(join(undone.backup, 'memory/accounts/owner/USER.md'), 'utf8')).toBe(
      'Written since\n',
    );
    // And it can be done again.
    await runCutover(config, LIST, base);
    expect(user('owner')).toContain('Likes chess');
  });

  it.each([
    ['misses a line', [{ ...LIST[3]!, splits: [{ to: 'devon', lines: '1-2' }] }], /leaves out/],
    [
      'was made from other files',
      [{ ...LIST[0]!, splits: [{ to: 'devon', lines: '1-9' }] }],
      /no lines/,
    ],
    ['names a stranger', [{ file: 'SUNNY.md', to: 'sam' }], /not an account/],
  ])('refuses a list that %s', async (_, changed, error) => {
    const list = LIST.map((e) => changed.find((c) => c.file === e.file) ?? e);
    const before = snapshot();
    await expect(runCutover(config, list, base)).rejects.toThrow(error);
    expect(snapshot()).toEqual(before);
  });
});
