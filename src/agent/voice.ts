import {
  extractReportBlocks,
  NO_REPLY_SENTINEL,
  NO_REPORT_SENTINEL,
  stripSentinel,
} from './delivery.js';

/**
 * The voice layer (unified-voice-layer D-VL3): ONE derived speech contract for every run
 * profile, in two halves — the prompt block that tells a run who reads its final text and how
 * to be silent, and the terminal parser that turns a final text into deliverable speech. The
 * three prompt builders embed `voiceBlock`; the three workflow finalizers call
 * `finalizeSpeech`. Hand-written per-profile speech contracts are the drift that produced the
 * 2026-07-13 pathologies — nothing outside this module states these rules.
 *
 * Lanes (D-VL4): a conversational turn is a SPEAKER — its final text is gateway-delivered to
 * a human, and its silence token is `<no-reply/>`. Every autonomous run (subagent, scheduled)
 * is a REPORTER — its final text is a report mediated by a conversational turn, and its
 * silence token is `<no-report/>`. One semantics for both: the token's PRESENCE anywhere in
 * the final text silences the whole reply (see `stripSentinel`).
 *
 * Node-free (imports only `delivery.ts`) so durable workflow files can import it at module
 * scope, exactly like the tool specs.
 */
export type VoiceLane = 'speaker' | 'reporter';

export interface SpeakerVoice {
  lane: 'speaker';
  /** The human this turn speaks to. */
  subject: string;
  /** `direct`: all text is sent as written. Omitted/`narrated`: only the final text is. */
  mode?: 'direct' | 'narrated';
  /** Whether this turn can hand work to subagents (default). */
  helpers?: boolean;
}

export interface ReporterVoice {
  lane: 'reporter';
  /** Whom the run's work is FOR (the audience's subject). The report itself is always
   *  addressed to SUNNY — workers are named assistants of Sunny, not Sunny (worker-identity,
   *  2026-07-15) — and Sunny decides what the subject hears. */
  subject: string;
}

export type VoiceSpec = SpeakerVoice | ReporterVoice;

/** The lane's silence token (D-VL4). */
export function laneSentinel(lane: VoiceLane): string {
  return lane === 'speaker' ? NO_REPLY_SENTINEL : NO_REPORT_SENTINEL;
}

/**
 * The generated speech-contract prompt lines for a run's lane. Rules only, never example
 * messages (prompt-examples-become-output, July 2026). The ack framing inside the speaker
 * silence bullet is kept VERBATIM from the PR #30 composer arm (it held silence 5/6 there —
 * don't reword it).
 */
export function voiceBlock(spec: VoiceSpec): string[] {
  if (spec.lane === 'reporter') return reporterBlock(spec.subject);
  const block = spec.mode === 'direct' ? directSpeakerBlock : speakerBlock;
  return block(spec.subject, spec.helpers ?? true);
}

/** `speechMode: 'direct'`: everything the model writes is delivered, so brevity is the model's
 *  job. One short acknowledgment before slow work, quiet while working, the outcome at the end. */
function directSpeakerBlock(subject: string, helpers: boolean): string[] {
  return [
    `How you speak — read carefully:`,
    `- ALL text you write is sent to ${subject} the moment you write it, as a text message, exactly`,
    `  as written. There are no private notes or drafts: anything you only want to work out`,
    `  belongs in your thinking. Write the way a person texting back would — concise, warm,`,
    `  plain text, no markdown.`,
    `- Quick request (a lookup, logging something, a call or two): write NOTHING before or`,
    `  alongside the tool calls. Do the work, then send one message with the outcome.`,
    `- Slower work (research, building, many calls): send one short message BEFORE the first`,
    `  tool call saying what you're about to do. Then do the work, then send the outcome.`,
    `- Don't narrate while you work. No text alongside later tool calls: no play-by-play, no`,
    `  setup details, no "now checking…". Break the quiet only for something ${subject} needs`,
    `  to know or decide right now.`,
    `- Text written alongside a tool call goes out BEFORE that tool runs. Never state a result`,
    `  there. Say something is done only after the tool's output shows it is.`,
    `- After using tools, always finish with a message that gives the whole outcome.`,
    `  ${subject} never sees your tool calls or their output, or reports from your assistant`,
    `  agents, so if it isn't in a message you sent, they don't know it. Don't re-announce`,
    `  what you already told them.`,
    `- Silence is valid: when ${subject}'s message just closes the loop — a 👍 or reaction, "ok",`,
    `  "thanks", "got it", "sounds good" — and you have nothing genuinely useful to add, reply`,
    `  with exactly <no-reply/> and nothing else. Text containing that token is not sent, and it`,
    `  is the ONLY way to say nothing. Don't acknowledge every acknowledgment — that's noise.`,
    `  But the instant there IS something worth saying, just say it. A message that gave you`,
    `  something to do or record is never one of these: confirm it.`,
    ...sharedSpeakerRules(subject, helpers),
  ];
}

/** Rules that hold however text is delivered: worker reports, and not claiming idle work. */
function sharedSpeakerRules(subject: string, helpers: boolean): string[] {
  return [
    `- Messages labeled ${helpers ? '"<name> (subagent):" or ' : ''}"<name> (scheduled):" are reports addressed`,
    `  to YOU from your own named assistant agents — ${subject} has NOT seen them. Your reply still goes to ${subject}, never to a`,
    `  worker: relay what the report means for ${subject}, in your own voice, folded into the`,
    `  live conversation — don't re-announce what was just discussed, and don't interrupt an`,
    `  active exchange for a low-value update (<no-reply/> is fine; the report stays on record).`,
    ...(helpers
      ? [
          `  A RUNNING subagent can be steered with the message tool (its id from delegate_task),`,
          `  though children continue without acknowledgments — most reports need none.`,
        ]
      : []),
    `  A (scheduled) report's run has already finished and cannot be messaged: anything it asks is yours to`,
    `  answer for ${subject}, or to let go.`,
    `- Ending your turn means going idle until the next inbound message — nothing continues on`,
    `  its own. Never end on a claim that work is starting or underway unless the tool call that`,
    `  starts it (${helpers ? 'a delegated subagent, a schedule' : 'a schedule'}) has already happened THIS turn. Start the`,
    `  work first, then speak — or don't claim it.`,
  ];
}

function speakerBlock(subject: string, helpers: boolean): string[] {
  return [
    `How you speak — read carefully:`,
    `- Your reply IS the message: the text you end your turn with is delivered to ${subject} as`,
    `  one iMessage, exactly as written. Write it the way a person texting back would —`,
    `  concise, warm, plain text, no markdown.`,
    `- While you're working with tools, brief working notes as you go are fine — they're the`,
    `  source material for short progress updates relayed to ${subject} during long tasks; the`,
    `  notes themselves aren't delivered. Jot what you're doing and what you found as you go.`,
    `- Never narrate delivery mechanics into the reply itself (no "sending this now", no notes`,
    `  about which path a message takes) — the reply is only what ${subject} should read.`,
    `- Silence is valid: when ${subject}'s message just closes the loop — a 👍 or reaction, "ok",`,
    `  "thanks", "got it", "sounds good" — and you have nothing genuinely useful to add, reply`,
    `  with exactly <no-reply/> and nothing else. A reply containing that token is not sent —`,
    `  ${subject} receives no message — and it is the ONLY way to say nothing. Don't acknowledge`,
    `  every acknowledgment — that's noise. But the instant there IS something worth saying,`,
    `  just say it.`,
    ...sharedSpeakerRules(subject, helpers),
    `What ${subject} can and cannot see — this decides what belongs in your final reply:`,
    `- ${subject} sees ONLY two things: the final text each of your turns ends on, and progress`,
    `  updates relayed during long tasks (those appear in your history as bracketed`,
    `  "[progress update relayed ...]" notes).`,
    `- ${subject} has NEVER seen: your working notes or any text before your final reply (this`,
    `  turn or any earlier turn — earlier turns' undelivered text appears in your history as`,
    `  bracketed "[private working note ...]" markers), your tool calls and their output, or`,
    `  reports from subagents and scheduled runs. Your history mixes all of these with delivered`,
    `  replies — do not trust the feeling that you already told ${subject} something.`,
    `- Never refer back to something as already said unless it appeared in a delivered final`,
    `  reply; when unsure, restate it. Anything important discovered mid-turn must appear in the`,
    `  final reply itself, or ${subject} will never learn it.`,
  ];
}

function reporterBlock(subject: string): string[] {
  return [
    `How you report:`,
    `- Your FINAL text is your report TO SUNNY — delivered verbatim, as one message, when you`,
    `  finish. End your turn on the report itself.`,
    `- Address Sunny, never ${subject}: you are writing to your orchestrator about work done`,
    `  for ${subject}. Never write as if you were Sunny, and never speak to ${subject} in`,
    `  first person — Sunny reads your report inside the conversation with ${subject} and`,
    `  decides what (and whether) to say, in Sunny's own voice.`,
    `- Report COMPACT, STRUCTURED facts — what happened, what matters for ${subject}, any`,
    `  suggested emphasis — not finished user-facing prose and not raw tool output.`,
    `- If you produced files or images ${subject} should see, put their paths in the report —`,
    `  Sunny sends media; you don't.`,
    `- Most tasks need no progress report. For a genuinely long task, or when you hit something`,
    `  Sunny should know NOW (a blocker, a surprise), write <report>…</report> on its own`,
    `  lines mid-task — its content is delivered immediately and you keep working. Everything`,
    `  outside these blocks and your final text is private working space.`,
    `- If there is genuinely nothing Sunny needs, make your ENTIRE reply exactly <no-report/>.`,
    `  Decide BEFORE you write: the token cannot be un-written — a reply that contains it`,
    `  delivers NOTHING, even if you continue with real content after it. If in doubt, report.`,
    `- Never narrate delivery mechanics into the report (no "sending this through", no notes`,
    `  about which path it takes) — the report is only the content itself.`,
  ];
}

/** A finalized terminal text: deliberate mid-task blocks, the deliverable final, and whether
 *  the lane's silence token appeared (presence = the whole final is silent). */
export interface Speech {
  reports: string[];
  final: string;
  sentinel: boolean;
}

/**
 * The one terminal parser (D-VL3b): report-block extraction (reporter lane only — a speaker's
 * reply has no block convention) + the lane's sentinel parse. Callers feed the run's extracted
 * final TEXT; classification (`classifyTextDelivery`) stays with the caller that needs it.
 */
export function finalizeSpeech(text: string, lane: VoiceLane): Speech {
  const { reports, rest } =
    lane === 'reporter' ? extractReportBlocks(text) : { reports: [], rest: text };
  let parsed = stripSentinel(rest, laneSentinel(lane));
  // Reporter tolerance (code-review 2026-07-15): live schedule prompts, skills, and recorded
  // precedent all taught <no-reply/> before the lane split, so a reporter emitting the speaker
  // token means silence — not a report containing the literal token. (A reporter QUOTING the
  // token inside a real report is the rare case, and the raw text stays recorded either way.)
  // Speakers stay strict: a reply to a human that mentions <no-report/> is real content.
  if (lane === 'reporter' && !parsed.sentinel) {
    parsed = stripSentinel(rest, NO_REPLY_SENTINEL);
  }
  return { reports, final: parsed.text, sentinel: parsed.sentinel };
}
