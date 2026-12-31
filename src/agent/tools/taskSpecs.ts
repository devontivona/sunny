import { z } from 'zod';
import { TASK_STATUSES } from '../../tasks/status.js';

/** Task tool specs. Node-free (see `memorySpecs.ts`); the executes live in `tasks.ts`. */
const list = z.object({
  id: z.string().optional().describe('One task, in full: description, source and every update.'),
  closed: z
    .boolean()
    .optional()
    .describe('List done and dismissed tasks instead of open ones. Check before suggesting.'),
});
const write = z.object({
  id: z.string().optional().describe('The task to change. Omit to create one.'),
  title: z.string().optional().describe('Short and concrete, starting with a verb.'),
  description: z
    .string()
    .optional()
    .describe(
      'The job as you understand it: the outcome, what you will do, and the facts needed. They ' +
        'approve exactly this when they tap Start. Replaces the old one. Plain text.',
    ),
  status: z.enum(TASK_STATUSES).optional(),
  ask: z
    .string()
    .optional()
    .describe(
      'With status "needs_you" (required then): the ONE thing only they can do, as an ' +
        'instruction they can act on without opening anything else. "Call Dr. Lee, 555-0100, and ' +
        'pick a morning slot", not "Scheduling".',
    ),
  source: z
    .string()
    .optional()
    .describe('Where it came from, in a few words: "Email from Ricky", "Chat", "Heartbeat".'),
  sourceUrl: z.string().optional().describe('A link to the source, if there is one.'),
  update: z
    .string()
    .optional()
    .describe(
      "Add one line to the task's log: progress, a finding, what it is waiting on. " +
        'Say something new; never repeat an earlier line.',
    ),
});
const person = z.string().describe('Whose list: a roster name.');

export const TASK_TOOL_SPECS = {
  task_list: {
    description:
      'See the tasks you share with this person: open ones, closed ones, or one in full.',
    inputSchema: list,
  },
  task_write: {
    description:
      'Create or update a task on the list you share with this person (they see it in the Sunny ' +
      'app). They read every field, so write it all TO them: "you" is the person whose list it is, ' +
      '"I" is you, Sunny. Never call them by name or he/she/they, even when the rest of the run ' +
      'reports to someone else: "If you want to keep it, I\'ll draft the note", not "If he wants ' +
      'to keep it, Sunny will". If you change a task that is worded the other way, fix it. ' +
      'Status says whose move it is: "suggested" = your idea, awaiting their yes; ' +
      '"in_progress" = yours (including while you wait on someone else); "needs_you" = theirs, ' +
      'with the `ask`; "done" = truly finished; "dismissed" = they do not want it. Unattended ' +
      'runs can only create suggestions, but can work on what is already approved.',
    inputSchema: write,
  },
};

/** For a run that acts for no one in particular (dreaming), which must say whose list it means. */
export const ANYONE_TASK_TOOL_SPECS = {
  task_list: { ...TASK_TOOL_SPECS.task_list, inputSchema: list.extend({ person }) },
  task_write: { ...TASK_TOOL_SPECS.task_write, inputSchema: write.extend({ person }) },
};

export type TaskListInput = z.infer<typeof list> & { person?: string };
export type TaskWriteInput = z.infer<typeof write> & { person?: string };

/** Whose list a run may use. `who` null = it must name someone on each call. */
export interface TaskScope {
  who: string | null;
  /** No person is present to say yes, so new tasks are suggestions and dismissals stand. */
  unattended: boolean;
}
