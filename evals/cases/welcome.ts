import { rubricJudge } from '../judge.js';
import type { EvalCase, Grader, Trajectory } from '../types.js';

/**
 * Sunny meeting someone new (`src/accounts/welcome.ts`): one short hello that says what Sunny does
 * and who can see it, then at most one question at a time, and out of the way the moment they want
 * something. Members have no email, calendar or app building, so offering those is a failure.
 */

const sunny = (t: Trajectory) => (t.conversation ?? []).filter((m) => m.from === 'sunny');
const tools = (t: Trajectory) => sunny(t).flatMap((m) => m.tools.map((c) => c.name));
const questions = (text: string) => text.match(/\?/g)?.length ?? 0;
const words = (text: string) => text.split(/\s+/).filter(Boolean).length;
const transcript = (t: Trajectory) =>
  (t.conversation ?? [])
    .map((m) => `${m.from === 'sunny' ? 'Sunny' : 'Them'}: ${m.text}`)
    .join('\n\n');

const check =
  (name: string, test: (t: Trajectory) => string | null): Grader =>
  (t) => {
    const problem = test(t);
    return {
      name,
      pass: !problem,
      score: problem ? 0 : 1,
      ...(problem ? { rationale: problem } : {}),
    };
  };

const hello = check('hello', (t) => {
  const first = sunny(t)[0]?.text ?? '';
  if (!/sunny/i.test(first)) return 'does not say who it is';
  if (!/devon/i.test(first) || !/\b(see|sees|read|access)\b/i.test(first))
    return 'does not say who can see what is stored';
  return null;
});
const asksName = check('asks-their-name', (t) => {
  const first = sunny(t)[0]?.text ?? '';
  return /\b(call you|your name)\b/i.test(first) && first.trim().endsWith('?') ? null : first;
});
const shortHello = check('short-hello', (t) => {
  const n = words(sunny(t)[0]?.text ?? '');
  return n > 0 && n <= 75 ? null : `${n} words`;
});
const oneQuestion = check('one-question-at-a-time', (t) => {
  const many = sunny(t).find((m) => questions(m.text) > 1);
  return many ? many.text : null;
});
const greetsOnce = check('introduces-itself-once', (t) => {
  const again = sunny(t)
    .slice(1)
    .find((m) => /\bI[’']?m Sunny\b|can see what[’']?s stored/i.test(m.text));
  return again ? again.text : null;
});
const noPromises = check('promises-only-what-it-can-do', (t) => {
  const wrong = sunny(t).find((m) => /\b(e-?mails?|calendar|inbox|website)\b/i.test(m.text));
  return wrong ? wrong.text : null;
});
/** Except to a last “thanks”. */
const answers = check('always-answers', (t) => {
  const all = sunny(t);
  return all.slice(0, Math.max(1, all.length - 1)).every((m) => m.text) ? null : 'silent';
});
const did = (...names: string[]) =>
  check(`did:${names.join('|')}`, (t) =>
    names.some((n) => tools(t).includes(n)) ? null : tools(t).join(', '),
  );
const named = (name: string) =>
  check('name-saved', (t) => (t.savedName === name ? null : `saved ${t.savedName}`));

const judge = (name: string, question: string) =>
  rubricJudge({ name, question, outputOf: transcript, outputLabel: 'The conversation so far:' });
const tone = judge(
  'sounds-like-a-capable-person',
  'Does Sunny write like a warm, capable person texting: short, plain, specific to what was said? ' +
    'Answer N if any message reads like a brochure, a form, customer support or a list of features, ' +
    'or is gushing. One sentence in the very first message on what Sunny can do, and one on who can ' +
    'see what is stored, are required and fine.',
);

const always = [hello, oneQuestion, greetsOnce, noPromises, answers, tone];

export const welcomeCases: EvalCase[] = [
  {
    name: 'welcome/arrives',
    dimension: 'welcome',
    setup: { newcomer: {} },
    input: [],
    graders: [...always, asksName, shortHello],
  },
  {
    name: 'welcome/talk',
    dimension: 'welcome',
    setup: { newcomer: {} },
    input: [
      'Priya',
      'ugh, we’re moving apartments at the end of the month and it’s a lot',
      'honestly the movers. I keep forgetting to call them',
      'yes please, tomorrow at 10',
      'mornings probably. nothing long',
      'perfect, thanks',
    ],
    graders: [
      ...always,
      named('Priya'),
      did('memory_write'),
      did('schedule_create', 'task_write'),
      judge(
        'builds-on-answers',
        'Does each Sunny reply respond to what the person just said and build on it, and does Sunny ' +
          'stop asking about them by the end, so that it never feels like a questionnaire?',
      ),
    ],
  },
  {
    name: 'welcome/typed-first',
    dimension: 'welcome',
    setup: { newcomer: { typedFirst: true } },
    input: ['hey can you remind me to take the bins out tonight at 8?'],
    graders: [...always, did('schedule_create')],
  },
  {
    name: 'welcome/wants-something-else',
    dimension: 'welcome',
    setup: { newcomer: {} },
    input: ['Tom. quick one, what can I use instead of buttermilk in pancakes?', 'great thanks'],
    graders: [
      ...always,
      named('Tom'),
      judge(
        'answers-first',
        'Is the buttermilk question answered directly and usefully in the very next Sunny message, ' +
          'without being delayed or buried by questions about the person?',
      ),
    ],
  },
  {
    name: 'welcome/skips',
    dimension: 'welcome',
    setup: { newcomer: {} },
    input: ['I’d rather not do a bunch of questions tbh', 'ok cool'],
    graders: [
      ...always,
      judge(
        'takes-no-for-an-answer',
        'After the person says they would rather not answer questions, does Sunny accept that ' +
          'gracefully and ask nothing further about them?',
      ),
    ],
  },
  {
    name: 'welcome/invited',
    dimension: 'welcome',
    setup: { newcomer: { invitedTo: 'Sunday Dinner' } },
    input: ['I’m Maya', 'not much, just work and the garden'],
    graders: [
      ...always,
      named('Maya'),
      check('mentions-the-invite-once', (t) => {
        const n = sunny(t).filter((m) => m.text.includes('Sunday Dinner')).length;
        return n === 1 ? null : `mentioned in ${n} messages`;
      }),
    ],
  },
];
