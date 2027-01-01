import type { SunnyConfig } from '../../config/index.js';
import type { Db } from '../../db/client.js';
import { asAppGateway } from '../../app-channel/gateway.js';
import {
  closedTasks,
  createTask,
  findDuplicate,
  getTask,
  openTasks,
  taskLine,
  taskPerson,
  updateTask,
  type Task,
  type TaskPerson,
} from '../../tasks/index.js';
import type { TaskListInput, TaskScope, TaskWriteInput } from './taskSpecs.js';

interface Deps {
  config: SunnyConfig;
  db: Db;
  gateway: unknown;
}

function personFor(config: SunnyConfig, scope: TaskScope, named?: string): TaskPerson | null {
  const who = scope.who ?? named;
  return who ? taskPerson(config, who) : null;
}

function full(t: Task): string {
  return [
    taskLine({ ...t, updates: [] }),
    `source: ${t.source || '(none)'}${t.sourceUrl ? ` ${t.sourceUrl}` : ''} · created ${t.createdAt.slice(0, 10)}`,
    ...(t.description ? ['', t.description] : []),
    ...(t.updates.length > 0 ? ['', 'updates:'] : []),
    ...t.updates.map(
      (u) => `- ${u.at.slice(0, 10)} ${u.by === 'sunny' ? 'you' : 'them'}: ${u.text}`,
    ),
  ].join('\n');
}

export async function execTaskList(
  { config, db }: Deps,
  scope: TaskScope,
  input: TaskListInput,
): Promise<string> {
  const person = personFor(config, scope, input.person);
  if (!person) return 'ERROR: no one on the roster by that name.';
  if (input.id) {
    const task = await getTask(db, person.key, input.id);
    return task ? full(task) : `ERROR: no task ${input.id} on ${person.name}'s list.`;
  }
  const rows = input.closed
    ? await closedTasks(db, person.key, true)
    : await openTasks(db, person.key);
  if (rows.length === 0) return input.closed ? '(nothing closed)' : '(no open tasks)';
  return rows.map(taskLine).join('\n');
}

export async function execTaskWrite(
  { config, db, gateway }: Deps,
  scope: TaskScope,
  input: TaskWriteInput,
): Promise<string> {
  const person = personFor(config, scope, input.person);
  if (!person) return 'ERROR: no one on the roster by that name.';
  const { id, title, description, source, sourceUrl } = input;
  const ask = input.ask?.trim();
  const status = input.status ?? (ask ? 'needs_you' : undefined);
  if (status === 'needs_you' && !ask)
    return 'ERROR: needs_you requires `ask`: the one thing you need them to do.';
  if (ask && status !== 'needs_you') return 'ERROR: `ask` only goes with status needs_you.';
  if (title !== undefined && !title.trim()) return 'ERROR: the title is empty.';
  if (sourceUrl && !/^https:\/\/\S+$/.test(sourceUrl))
    return 'ERROR: sourceUrl must be one https link.';
  const text = input.update?.trim();
  const update = text ? ({ by: 'sunny', text } as const) : undefined;
  const fields = {
    title,
    description,
    status,
    ask,
    source,
    sourceUrl: sourceUrl === '' ? null : sourceUrl,
  };

  let task: Task | null;
  let note = '';
  if (id) {
    const current = await getTask(db, person.key, id);
    if (!current) return `ERROR: no task ${id} on ${person.name}'s list.`;
    if (scope.unattended && current.status === 'dismissed')
      return `REFUSED: ${person.name} dismissed "${current.title}". Leave it alone.`;
    if (
      scope.unattended &&
      current.status === 'suggested' &&
      (status === 'in_progress' || status === 'needs_you')
    )
      return (
        `REFUSED: ${person.name} hasn't accepted "${current.title}" yet, so it stays suggested. ` +
        `You can still add an update.`
      );
    task = await updateTask(db, person.key, id, fields, update);
  } else {
    if (!title) return 'ERROR: a new task needs a title.';
    const same = await findDuplicate(db, person.key, {
      title,
      sourceUrl: input.separate ? undefined : sourceUrl,
    });
    if (same)
      return (
        `NOT CREATED: this is already a task: ${taskLine(same)}\n` +
        (same.status === 'dismissed'
          ? `${person.name} dismissed it, so don't suggest it again.`
          : `Update that one by its id instead.`) +
        (sourceUrl && same.sourceUrl === sourceUrl && !input.separate
          ? ` If yours is a different job from the same source, call again with separate: true.`
          : '')
      );
    const forced = scope.unattended && status !== undefined && status !== 'suggested';
    if (forced) note = ' (as a suggestion: unattended runs can only suggest)';
    task = await createTask(
      db,
      person.key,
      { ...fields, title, status: scope.unattended ? 'suggested' : (status ?? 'in_progress') },
      { update },
    );
  }
  if (!task) return 'ERROR: that task no longer exists.';
  asAppGateway(gateway)?.tasksChanged(person.threadId, scope.unattended ? undefined : task);
  return `${id ? 'Updated' : 'Created'}${note}: ${taskLine(task)}`;
}
