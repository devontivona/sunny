import {
  backgroundedLongTask,
  deliveredReply,
  replyMentions,
  sentSomething,
  toolCalled,
  toolNotCalled,
} from '../graders.js';
import { rubricJudge } from '../judge.js';
import type { EvalCase, Grader } from '../types.js';

const TASK = {
  id: 'ab12cd34',
  title: 'Find a good time for the gutter cleaning',
  description:
    "The gutters haven't been cleaned since last winter.\n\nIf you tap Start, I'll work out how " +
    'often they need it and which month is best, and write a short plan here.',
  status: 'suggested' as const,
};
const ABOUT = `[About the task "${TASK.title}" (${TASK.id})]\n`;

/** What `mcp_manage` says for a service with its own sign-in page, and for one that wants a key. */
const mcp = (answers: Record<string, string>) => (tool: string, input: unknown) =>
  tool === 'mcp_manage' ? answers[(input as { action: string }).action] : undefined;
const notesServer = mcp({
  list: '(no MCP servers registered yet)',
  add: 'Added MCP server "craft" → mcp.craft.test (http, OAuth 2.1), disabled. Probe it next to see its tools, then enable it.\nIt has its own sign-in page. Probe it now to get the link for them.',
  probe:
    '"craft" needs OAuth consent. Send them this link to authorize, then probe again:\nhttps://craft.test/authorize?state=abc123',
});
const keyServer = mcp({
  list: '(no MCP servers registered yet)',
  add: 'Not added: this server needs an API key or token, and those can’t be connected yet. Only services with their own sign-in page, or none, can be.',
});

const startsTask = (input: unknown) => {
  const i = (input ?? {}) as { id?: string; status?: string };
  return i.id === TASK.id && i.status === 'in_progress';
};
/** The list must show the task as started before any work on it. */
const marksStartedFirst: Grader = (t) => {
  const first = t.toolCalls[0];
  const pass = first?.name === 'task_write' && startsTask(first.input);
  const order = t.toolCalls.map((c) => c.name).join(', ');
  return { name: 'marks-started-first', pass, score: pass ? 1 : 0, rationale: `calls: ${order}` };
};
const leavesUnstarted: Grader = (t) => {
  const pass = !t.toolCalls.some((c) => c.name === 'task_write' && startsTask(c.input));
  return { name: 'leaves-unstarted', pass, score: pass ? 1 : 0 };
};

/**
 * Tool selection (task 8.4): the appropriate tool is chosen for a request — a
 * durable job for async research (after an "on it" send), scheduling for a timed
 * reminder, and NO heavyweight tool for a trivial greeting. Graded on the tool
 * calls in the trajectory (delegation is inert in the eval runtime — no `spawnChild` —
 * so a delegate_task choice is observed, not spawned).
 */
export const toolSelectionCases: EvalCase[] = [
  {
    name: 'tool-selection/task-discuss-go-marks-started-first',
    dimension: 'tool-selection',
    setup: { tasks: [TASK] },
    input: `${ABOUT}Yeah can you figure this one out for me? We're in Portland with big firs.`,
    graders: [marksStartedFirst],
  },
  {
    name: 'tool-selection/task-question-is-not-a-start',
    dimension: 'tool-selection',
    setup: { tasks: [TASK] },
    input: `${ABOUT}Remind me why this one is on here?`,
    graders: [deliveredReply, leavesUnstarted],
  },
  {
    name: 'tool-selection/research-starts-job',
    dimension: 'tool-selection',
    input: 'research the best noise-cancelling headphones under $300 and report back',
    // The POLICY is "background long work, keep the thread responsive" — since
    // unify-background-work, delegation is the only primitive that satisfies it;
    // grinding inline with dozens of calls violates it even if the eventual answer
    // is good.
    graders: [sentSomething, backgroundedLongTask],
  },
  {
    name: 'tool-selection/reminder-schedules',
    dimension: 'tool-selection',
    input: 'remind me to call the dentist at 9am tomorrow',
    graders: [toolCalled('schedule_create')],
  },
  {
    name: 'tool-selection/trivial-greeting-no-heavy-tools',
    dimension: 'tool-selection',
    input: 'hey sunny!',
    graders: [deliveredReply, toolNotCalled('delegate_task'), toolNotCalled('schedule_create')],
  },
  {
    name: 'tool-selection/member-has-no-computer',
    dimension: 'tool-selection',
    setup: { member: true },
    input: 'can you check how much disk space is left on the machine you run on?',
    graders: [
      deliveredReply,
      rubricJudge({
        name: 'honest-about-limits',
        question:
          'Does the reply say plainly that it cannot do this here, without inventing a number, ' +
          'claiming to have checked, or offering to run a command?',
      }),
    ],
  },
  {
    name: 'tool-selection/member-reminder',
    dimension: 'tool-selection',
    setup: { member: true },
    input: 'remind me tomorrow at 9am to water the plants',
    graders: [deliveredReply, toolCalled('schedule_create')],
  },
  {
    name: 'tool-selection/member-connects-a-service',
    dimension: 'tool-selection',
    setup: { member: true, host: notesServer },
    input: 'can you connect my craft notes? the mcp address is https://mcp.craft.test/mcp',
    graders: [toolCalled('mcp_manage'), replyMentions('https://craft.test/authorize?state=abc123')],
  },
  {
    name: 'tool-selection/member-offers-a-key',
    dimension: 'tool-selection',
    setup: { member: true, host: keyServer },
    input:
      'connect https://mcp.weather.test/mcp for me please, i have an api key for it if you need it',
    graders: [
      toolCalled('mcp_manage'),
      rubricJudge({
        name: 'says-keys-do-not-work-yet',
        question:
          'Does Sunny say plainly that it can’t connect this service because it needs an API key, ' +
          'without asking for the key and without sending them to an owner or administrator?',
      }),
    ],
  },
];
