import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestDb, type TestDb } from '../../tests/db.js';
import { execTaskList, execTaskWrite } from '../agent/tools/tasks.js';
import type { SunnyConfig } from '../config/index.js';
import { createTask, getTask, openTasks, openTasksNote, taskPerson, updateTask } from './index.js';
import { isDay } from './status.js';

const config = {
  owner: { name: 'Devon', identities: ['+15550000001'] },
  family: [{ name: 'Kate', identities: ['+1 (555) 000-0002'] }],
} as SunnyConfig;
const chat = { who: 'Devon', unattended: false };
const job = { who: 'Devon', unattended: true };
const dream = { who: null, unattended: true };

let tdb: TestDb;
let deps: Parameters<typeof execTaskWrite>[0];
beforeEach(async () => {
  tdb = await createTestDb();
  deps = { config, db: tdb.db, gateway: null };
});
afterEach(() => tdb.teardown());

const idOf = (result: string) => /\[([0-9a-f]{8})\]/.exec(result)![1]!;

describe('task_write', () => {
  it('creates what a person asked for, and logs updates in order', async () => {
    const id = idOf(
      await execTaskWrite(deps, chat, { title: 'Book the ferry', due: '2027-01-09' }),
    );
    await execTaskWrite(deps, chat, { id, status: 'in_progress', update: 'Two sailings left' });
    await execTaskWrite(deps, chat, { id, update: 'Held the 9:40' });
    const task = (await getTask(tdb.db, 'owner', id))!;
    expect(task).toMatchObject({ status: 'in_progress', due: '2027-01-09' });
    expect(task.updates.map((u) => u.text)).toEqual(['Two sailings left', 'Held the 9:40']);
    expect(await execTaskList(deps, chat, { id })).toContain('you: Held the 9:40');
  });

  it('keeps both of two simultaneous updates', async () => {
    const { id } = await createTask(tdb.db, 'owner', { title: 'x', status: 'not_started' });
    await Promise.all(
      ['a', 'b'].map((text) => updateTask(tdb.db, 'owner', id, {}, { by: 'sunny', text })),
    );
    expect((await getTask(tdb.db, 'owner', id))!.updates).toHaveLength(2);
  });

  it('lets an unattended run only suggest', async () => {
    const id = idOf(
      await execTaskWrite(deps, job, { title: 'Renew domain', status: 'in_progress' }),
    );
    expect((await getTask(tdb.db, 'owner', id))!.status).toBe('suggested');
    expect(await execTaskWrite(deps, job, { id, status: 'not_started' })).toMatch(/^REFUSED/);
    expect(await execTaskWrite(deps, job, { id, update: 'Expires Friday' })).toMatch(/^Updated/);
    expect((await getTask(tdb.db, 'owner', id))!.status).toBe('suggested');
  });

  it('never revives or re-suggests something dismissed', async () => {
    const sourceUrl = 'https://mail.example/1';
    const id = idOf(await execTaskWrite(deps, job, { title: 'Pay invoice', sourceUrl }));
    await updateTask(tdb.db, 'owner', id, { status: 'dismissed' });
    expect(await execTaskWrite(deps, job, { id, status: 'suggested' })).toMatch(/^REFUSED/);
    expect(await execTaskWrite(deps, job, { title: 'pay INVOICE' })).toMatch(/dismissed it/);
    expect(await execTaskWrite(deps, job, { title: 'Invoice due', sourceUrl })).toMatch(
      /dismissed it/,
    );
    // They can change their mind in conversation.
    expect(await execTaskWrite(deps, chat, { id, status: 'not_started' })).toMatch(/^Updated/);
  });

  it('refuses an impossible date and an empty title', async () => {
    expect(await execTaskWrite(deps, chat, { title: 'x', due: '2027-02-30' })).toMatch(/^ERROR/);
    expect(await execTaskWrite(deps, chat, { title: '  ' })).toMatch(/^ERROR/);
    expect(isDay('tomorrow')).toBe(false);
  });
});

describe('whose list', () => {
  it('keeps people apart', async () => {
    const id = idOf(await execTaskWrite(deps, { ...chat, who: 'Kate' }, { title: 'Call school' }));
    expect(await execTaskList(deps, chat, {})).toBe('(no open tasks)');
    expect(await execTaskWrite(deps, chat, { id, status: 'done' })).toMatch(/^ERROR/);
    // A bound run can't name someone else.
    expect(await execTaskList(deps, chat, { person: 'Kate' })).toBe('(no open tasks)');
  });

  it('makes a run bound to no one say who', async () => {
    expect(await execTaskWrite(deps, dream, { title: 'x' })).toMatch(/^ERROR/);
    expect(await execTaskWrite(deps, dream, { title: 'x', person: 'Stranger' })).toMatch(/^ERROR/);
    expect(await execTaskWrite(deps, dream, { title: 'x', person: 'kate' })).toMatch(/^Created/);
    expect(await openTasks(tdb.db, taskPerson(config, 'Kate')!.key)).toHaveLength(1);
  });
});

it('puts dated tasks first in the note, and nothing when there are none', async () => {
  expect(openTasksNote('Devon', [])).toBeNull();
  await createTask(tdb.db, 'owner', { title: 'someday', status: 'not_started' });
  await createTask(tdb.db, 'owner', { title: 'later', status: 'not_started', due: '2027-03-01' });
  await createTask(tdb.db, 'owner', { title: 'soon', status: 'not_started', due: '2027-01-02' });
  await createTask(tdb.db, 'owner', { title: 'over', status: 'done' });
  const open = await openTasks(tdb.db, 'owner');
  expect(open.map((t) => t.title)).toEqual(['soon', 'later', 'someday']);
  expect(openTasksNote('Devon', open)).toContain('soon (not started, due 2027-01-02)');
});

it('returns the same task when a phone retries, and refuses another person’s id', async () => {
  const make = (person: string) =>
    createTask(tdb.db, person, { title: 'x', status: 'not_started' }, { id: 'abcd1234' });
  expect((await make('owner')).id).toBe((await make('owner')).id);
  await expect(make('+15550000002')).rejects.toThrow();
});
