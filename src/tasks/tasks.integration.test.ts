import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestDb, type TestDb } from '../../tests/db.js';
import { execTaskList, execTaskWrite } from '../agent/tools/tasks.js';
import type { SunnyConfig } from '../config/index.js';
import {
  actOnTask,
  createTask,
  getTask,
  openTasks,
  openTasksNote,
  taskPerson,
  updateTask,
} from './index.js';
import { isDay, type TaskAction } from './status.js';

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
    const id = idOf(await execTaskWrite(deps, chat, { title: 'Book the ferry' }));
    await execTaskWrite(deps, chat, { id, status: 'in_progress', update: 'Two sailings left' });
    await execTaskWrite(deps, chat, { id, update: 'Held the 9:40' });
    const task = (await getTask(tdb.db, 'owner', id))!;
    expect(task).toMatchObject({ status: 'in_progress' });
    expect(task.updates.map((u) => u.text)).toEqual(['Two sailings left', 'Held the 9:40']);
    expect(await execTaskList(deps, chat, { id })).toContain('you: Held the 9:40');
  });

  it('keeps both of two simultaneous updates', async () => {
    const { id } = await createTask(tdb.db, 'owner', { title: 'x', status: 'in_progress' });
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
    expect(await execTaskWrite(deps, job, { id, status: 'in_progress' })).toMatch(/^REFUSED/);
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
    // One email can hold two jobs.
    expect(
      await execTaskWrite(deps, job, { title: 'Update the W-9', sourceUrl, separate: true }),
    ).toMatch(/^Created/);
    expect(
      await execTaskWrite(deps, job, { title: 'Pay invoice', sourceUrl, separate: true }),
    ).toMatch(/dismissed it/);
    // They can change their mind in conversation.
    expect(await execTaskWrite(deps, chat, { id, status: 'in_progress' })).toMatch(/^Updated/);
  });

  it('hands a task to them only with an ask, which goes when it is Sunny’s move again', async () => {
    const id = idOf(await execTaskWrite(deps, chat, { title: 'See the dentist' }));
    expect(await execTaskWrite(deps, chat, { id, status: 'needs_you' })).toMatch(/^ERROR/);
    expect(await execTaskWrite(deps, chat, { id, status: 'done', ask: 'Call' })).toMatch(/^ERROR/);
    // Approved work moves along unattended.
    await execTaskWrite(deps, job, { id, status: 'needs_you', ask: 'Pick a morning' });
    expect(await getTask(tdb.db, 'owner', id)).toMatchObject({
      status: 'needs_you',
      ask: 'Pick a morning',
    });
    expect(await execTaskList(deps, chat, {})).toContain('needs you) · you asked: Pick a morning');
    await actOnTask(tdb.db, 'owner', id, 'did_it', '');
    expect(await getTask(tdb.db, 'owner', id)).toMatchObject({ status: 'in_progress', ask: null });
  });

  it('refuses an impossible date, an empty title and a source that is not a link', async () => {
    expect(await execTaskWrite(deps, chat, { title: 'x', sourceUrl: 'email 812' })).toMatch(
      /^ERROR/,
    );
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

it('puts the latest task first in the note, without its due date, and nothing when there are none', async () => {
  expect(openTasksNote('Devon', [])).toBeNull();
  await createTask(tdb.db, 'owner', { title: 'older', status: 'in_progress', due: '2027-01-02' });
  await createTask(tdb.db, 'owner', { title: 'newer', status: 'in_progress' });
  await createTask(tdb.db, 'owner', { title: 'over', status: 'done' });
  const open = await openTasks(tdb.db, 'owner');
  expect(open.map((t) => t.title)).toEqual(['newer', 'older']);
  expect(openTasksNote('Devon', open)).toContain('older (in progress)');
});

it('returns the same task when a phone retries, and refuses another person’s id', async () => {
  const make = (person: string) =>
    createTask(tdb.db, person, { title: 'x', status: 'in_progress' }, { id: 'abcd1234' });
  expect((await make('owner')).id).toBe((await make('owner')).id);
  await expect(make('+15550000002')).rejects.toThrow();
});

it('applies a tap once, and only where it makes sense', async () => {
  const { id } = await createTask(tdb.db, 'owner', { title: 'x', status: 'suggested' });
  const act = (action: TaskAction, note = '', who = 'owner') =>
    actOnTask(tdb.db, who, id, action, note);
  expect(await act('did_it')).toBeNull();
  expect(await act('start', '', '+15550000002')).toBeNull();
  const taps = await Promise.all([act('start'), act('start')]);
  expect(taps.filter(Boolean)).toHaveLength(1);
  expect(await act('finish', 'Kate did it')).toMatchObject({ status: 'done' });
  const { updates } = (await act('start'))!;
  expect(updates.map((u) => u.text)).toEqual([
    'Said to start',
    'Already taken care of: Kate did it',
    'Said to start',
  ]);
});
