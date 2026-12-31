/** Task statuses. Kept free of Node imports: workflow code and tool specs import it. */
export const TASK_STATUSES = [
  'suggested', // Sunny's idea; the person hasn't said yes
  'not_started',
  'in_progress',
  'done',
  'dismissed', // the person doesn't want it done; never suggest it again
] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];
export const OPEN_STATUSES = ['suggested', 'not_started', 'in_progress'] as const;

export const isTaskStatus = (s: unknown): s is TaskStatus =>
  (TASK_STATUSES as readonly unknown[]).includes(s);

/** A real calendar date as YYYY-MM-DD. */
export function isDay(s: unknown): s is string {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(s);
}
