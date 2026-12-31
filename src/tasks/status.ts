/**
 * Task statuses: each says whose move it is. Kept free of Node imports: workflow code and tool
 * specs import it.
 */
export const TASK_STATUSES = [
  'suggested', // Sunny's idea; waiting for the person's yes
  'in_progress', // Sunny's move
  'needs_you', // the person's move; `ask` says what
  'done',
  'dismissed', // the person doesn't want it done; never suggest it again
] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];
export const OPEN_STATUSES = ['suggested', 'in_progress', 'needs_you'] as const;

/**
 * What a person can do to a task from the app. Each is something they are telling Sunny, so each
 * reaches the conversation (`AppGateway.tap`) and Sunny acts on it.
 */
export const TASK_ACTIONS = {
  /** Yes, do it as described. Also reopens a finished one. */
  start: { from: ['suggested', 'done', 'dismissed'], to: 'in_progress', log: 'Said to start' },
  /** They did what Sunny asked of them; Sunny carries on. */
  did_it: { from: ['needs_you'], to: 'in_progress', log: 'Did it' },
  /** It got done some other way. */
  finish: { from: OPEN_STATUSES, to: 'done', log: 'Already taken care of' },
  dismiss: { from: OPEN_STATUSES, to: 'dismissed', log: 'Dismissed' },
} as const satisfies Record<string, { from: readonly TaskStatus[]; to: TaskStatus; log: string }>;
export type TaskAction = keyof typeof TASK_ACTIONS;

export const isTaskAction = (s: unknown): s is TaskAction =>
  typeof s === 'string' && Object.hasOwn(TASK_ACTIONS, s);

/** A real calendar date as YYYY-MM-DD. */
export function isDay(s: unknown): s is string {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(s);
}
