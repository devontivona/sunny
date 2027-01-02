import { and, asc, desc, eq, inArray, isNull, lte, sql } from 'drizzle-orm';
import { accountsOf, OWNER_ACCOUNT_ID, type Account } from '../accounts/directory.js';
import type { Scope } from '../accounts/scope.js';
import { accountOfThread, threadsOf } from '../accounts/threads.js';
import { pathNamer } from '../agent/tools/memory.js';
import type { Db } from '../db/client.js';
import { dreamState, messages, threadCompactions } from '../db/schema.js';
import type { SunnyConfig } from '../config/index.js';
import { isGroupThreadId } from '../gateway/threadId.js';
import { lintIndexFromDisk, renderLintReport, type IndexLint } from './memory.js';
import { stripBinaryRuns } from '../agent/delivery.js';
import { inline, quoted, relayOf } from '../untrusted.js';

/**
 * The dreaming job's DETERMINISTIC operations (context-lifecycle), owned by the repo (typed,
 * tested) — never prompt prose. The prompt decides WHAT to memorize and WHERE to cut; these decide
 * what is true and what is valid. Each works for ONE account: it sees that account's conversations
 * and no others. A run reaches them as the `dream_*` tools, a person as `sunny dream`.
 *
 * - `digest`  — everything said since this account's watermark, grouped per thread with
 *               attribution, attachment paths, bounded tool traces, lull markers, prior
 *               compaction summaries, and a suggested compaction boundary per thread.
 * - `compact` — write one thread's compaction summary, guarded by the full validation
 *               matrix (the correctness-critical half of the feature).
 * - `advance` — move this account's watermark to a covered-through row.
 *
 * Functions are importable and integration-tested without spawning a process; the CLI
 * entry (`src/cli/index.ts`) is a thin parser. Failures throw `CliError` with a message
 * written for a MODEL to read and correct from; the entry maps them to non-zero exits.
 */

/** A validation/usage failure the model can act on (exit 1, message on stderr). */
export class CliError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CliError';
  }
}

/** The one watermark from before accounts: where an owner without their own starts. */
const GLOBAL = 'global';

/** Inter-message gap above which the digest renders a lull marker (episode-boundary hint). */
const LULL_THRESHOLD_MS = 30 * 60_000;

/** Bounded rendering caps — one huge row must not eat the whole digest. */
const ROW_TEXT_MAX_CHARS = 4000;
const TOOL_TRACE_MAX = 12;
const TOOL_TRACE_CHARS = 160;
/** Row-fetch bound for the span query; the char cap is the real limiter, this just keeps
 *  a pathological backlog from ballooning memory. Hitting it reports a partial cover. */
const SPAN_ROW_LIMIT = 2000;
/** Newest-first rows examined per thread for the boundary suggestion. */
const BOUNDARY_SCAN_LIMIT = 500;

// --- shared row shapes -------------------------------------------------------------

export interface DigestRow {
  threadId: string;
  messageId: string;
  role: string;
  senderId: string;
  senderName: string | null;
  /** Said by the person this dream is for, which decides where its facts belong. */
  isThem: boolean;
  text: string;
  payload: unknown;
  createdAt: Date;
}

export interface ThreadSection {
  threadId: string;
  rows: DigestRow[];
  /** The thread's current compaction summary (what the next summary must fold forward). */
  priorSummary: { summary: string; boundaryCreatedAt: Date } | null;
  suggestion: BoundarySuggestion | null;
  /** A group: its summary is read by everyone in it, so a private dream doesn't write one. */
  shared: boolean;
}

export interface BoundarySuggestion {
  messageId: string;
  createdAt: Date;
  role: string;
  /** Estimated tokens of verbatim tail left if compacted exactly here. */
  tailTokens: number;
  /** Estimated tokens of the thread's whole uncompacted tail right now. */
  totalTokens: number;
}

export interface DigestInput {
  now: Date;
  watermark: { createdAt: Date; messageId: string } | null;
  threads: ThreadSection[];
  indexLint: IndexLint;
  /** True when the span was cut by the char/row cap (older-first partial cover). */
  partial: boolean;
  /** The newest row INCLUDED — what `advance` should move the watermark to. */
  coveredThrough: { threadId: string; messageId: string; createdAt: Date } | null;
  tokenTarget: number;
}

// --- token estimation + boundary suggestion (pure) ----------------------------------

/** Rough token estimate for one stored row: payload-chars/4 (the payload is what actually
 *  replays into the prompt), falling back to the text projection. */
export function estimateRowTokens(row: { text: string; payload: unknown }): number {
  let chars = row.text.length;
  if (row.payload != null) {
    try {
      chars = JSON.stringify(row.payload).length;
    } catch {
      /* keep the text estimate */
    }
  }
  return Math.ceil(chars / 4);
}

/**
 * Suggest a compaction boundary for one thread (pure): walking newest→oldest over the
 * thread's uncompacted tail, the FIRST row at which the accumulated tail estimate reaches
 * the token target — compacting there leaves ≈ target tokens verbatim. A CEILING, not a
 * cut point: the dream compacts at the nearest conversational seam AT-OR-BEFORE it.
 * Rows fresher than the margin can't be boundaries (compact would refuse), so they count
 * toward the tail but are never suggested. Returns null when the tail is under target.
 */
export function suggestBoundary(
  rowsNewestFirst: Array<{
    messageId: string;
    createdAt: Date;
    role: string;
    tokens: number;
  }>,
  tokenTarget: number,
  freshCutoff: Date,
): BoundarySuggestion | null {
  let acc = 0;
  let suggestion: BoundarySuggestion | null = null;
  for (const row of rowsNewestFirst) {
    acc += row.tokens;
    if (suggestion === null && acc >= tokenTarget && row.createdAt < freshCutoff) {
      suggestion = {
        messageId: row.messageId,
        createdAt: row.createdAt,
        role: row.role,
        tailTokens: acc - row.tokens,
        totalTokens: 0, // filled below
      };
    }
  }
  if (!suggestion) return null;
  return { ...suggestion, totalTokens: acc };
}

// --- digest rendering (pure) ---------------------------------------------------------

/** One bounded line per tool part in an assistant row's payload — the digest's view of
 *  what the turn DID (its `text` head already carries what it said). */
export function toolTraceLines(payload: unknown): string[] {
  const parts = (payload as { parts?: Array<Record<string, unknown>> } | null)?.parts;
  if (!Array.isArray(parts)) return [];
  const lines: string[] = [];
  let more = 0;
  for (const p of parts) {
    const type = typeof p.type === 'string' ? p.type : '';
    if (!type.startsWith('tool-')) continue;
    if (lines.length >= TOOL_TRACE_MAX) {
      more++;
      continue;
    }
    let input = '';
    try {
      input = typeof p.input === 'string' ? p.input : JSON.stringify(p.input ?? '');
    } catch {
      input = '';
    }
    const brief = stripBinaryRuns(input).replace(/\s+/g, ' ');
    const clipped =
      brief.length > TOOL_TRACE_CHARS ? `${brief.slice(0, TOOL_TRACE_CHARS)}…` : brief;
    lines.push(`    tool ${type.slice('tool-'.length)}: ${clipped}`);
  }
  if (more > 0) lines.push(`    (… ${more} more tool calls)`);
  return lines;
}

/** Attachment lines for a digest row (name + saved path — the permanence contract). */
function digestAttachmentLines(payload: unknown, at: (path: string) => string): string[] {
  const parts = (payload as { parts?: Array<Record<string, unknown>> } | null)?.parts;
  if (!Array.isArray(parts)) return [];
  const lines: string[] = [];
  for (const p of parts) {
    if (p.type !== 'data-attachment') continue;
    const ref = p.data as { name?: string; mediaType?: string; path?: string | null } | undefined;
    if (!ref) continue;
    lines.push(
      ref.path
        ? `    attachment: ${ref.name} (${ref.mediaType}) — saved at ${at(ref.path)}`
        : `    attachment: ${ref.name} (${ref.mediaType}) — not saved`,
    );
  }
  return lines;
}

/** The spoken/narration head of a row's text projection — the `[tool results]` extract
 *  (projection v2) is re-derived as bounded traces instead of replayed wholesale. */
export function spokenHead(text: string): string {
  const head = text.split('\n[tool results]\n')[0] ?? text;
  return head.length > ROW_TEXT_MAX_CHARS ? `${head.slice(0, ROW_TEXT_MAX_CHARS)}…(clipped)` : head;
}

/** Deterministic speaker attribution, so the dream never GUESSES whose fact it is reading. */
export function whoOf(row: {
  role: string;
  senderId: string;
  senderName: string | null;
  isThem: boolean;
}): string {
  if (row.role === 'assistant') return 'Sunny';
  const name = row.senderName ?? row.senderId;
  return row.isThem ? `${name} (them)` : name;
}

function fmtTs(d: Date): string {
  return d.toISOString().replace('T', ' ').slice(0, 16);
}

function fmtLull(ms: number): string {
  const h = ms / 3_600_000;
  return h >= 1 ? `${h.toFixed(1)}h` : `${Math.round(ms / 60_000)}m`;
}

/** Render one thread's digest section (pure; unit-tested). */
export function renderThreadSection(
  section: ThreadSection,
  tokenTarget: number,
  at: (path: string) => string = (path) => path,
): string {
  const lines: string[] = [];
  lines.push(`--- THREAD ${section.threadId} — ${section.rows.length} new message(s) ---`);
  if (section.priorSummary) {
    lines.push(
      `Prior compaction summary (covers through ${fmtTs(section.priorSummary.boundaryCreatedAt)}) — fold it forward, don't lose it:`,
    );
    lines.push(...section.priorSummary.summary.split('\n').map((l) => `  | ${l}`));
  }
  lines.push('');
  let prev: Date | null = null;
  for (const row of section.rows) {
    if (prev && row.createdAt.getTime() - prev.getTime() > LULL_THRESHOLD_MS) {
      lines.push(`— lull: ${fmtLull(row.createdAt.getTime() - prev.getTime())} —`);
    }
    prev = row.createdAt;
    const relay = relayOf(row.payload);
    lines.push(
      relay
        ? `[${fmtTs(row.createdAt)}] PASSED ON from ${inline(relay.from.name)} [id:${row.messageId}]:\n${quoted(spokenHead(relay.text))}`
        : `[${fmtTs(row.createdAt)}] ${whoOf(row)} [id:${row.messageId}]: ${spokenHead(row.text)}`,
    );
    lines.push(...digestAttachmentLines(row.payload, at));
    if (row.role === 'assistant') lines.push(...toolTraceLines(row.payload));
  }
  lines.push('');
  if (section.shared) {
    lines.push('A group chat: read it, but do not compact it.');
  } else if (section.suggestion) {
    const s = section.suggestion;
    lines.push(
      `Suggested compaction boundary: [id:${s.messageId}] ${fmtTs(s.createdAt)} (${s.role === 'assistant' ? 'an assistant turn' : 'a user message — cut EARLIER, after an assistant turn'}) — ` +
        `compacting here leaves ~${Math.round(s.tailTokens / 1000)}k tokens of verbatim tail ` +
        `(tail now ~${Math.round(s.totalTokens / 1000)}k, target ${Math.round(tokenTarget / 1000)}k). ` +
        `This is a CEILING: cut at the nearest conversational seam at-or-before it.`,
    );
  } else {
    lines.push(
      `Tail under the ${Math.round(tokenTarget / 1000)}k-token target — no compaction needed.`,
    );
  }
  return lines.join('\n');
}

/** What the digest says when nothing is new (the dream ends there). */
export const IDLE_MARKER = 'IDLE: nothing new since the last dream watermark.';

/** Render the whole digest (pure; unit-tested). */
export function renderDigest(input: DigestInput, at?: (path: string) => string): string {
  if (input.threads.length === 0) {
    return `${IDLE_MARKER}\n(watermark: ${input.watermark ? `${input.watermark.createdAt.toISOString()} [id:${input.watermark.messageId}]` : 'none — first dream'})`;
  }
  const lines: string[] = [];
  lines.push('=== DREAM DIGEST ===');
  lines.push(
    `Watermark: ${input.watermark ? `${input.watermark.createdAt.toISOString()} [id:${input.watermark.messageId}]` : 'none — first dream (covering from the beginning)'}`,
  );
  if (input.partial) {
    lines.push(
      `PARTIAL: the unprocessed span exceeded the digest cap — this digest covers the OLDEST content first. ` +
        `Process it, advance to the covered-through row below, and the next dream continues from there.`,
    );
  }
  lines.push('');
  for (const section of input.threads) {
    lines.push(renderThreadSection(section, input.tokenTarget, at));
    lines.push('');
  }
  lines.push('=== INDEX LINT ===');
  lines.push(renderLintReport(input.indexLint));
  lines.push('');
  lines.push('=== WHEN DONE ===');
  if (input.coveredThrough) {
    lines.push(
      'After memorizing (and compacting where suggested), advance the watermark EXACTLY so:',
    );
    lines.push(
      `  dream_advance(thread: '${input.coveredThrough.threadId}', message: '${input.coveredThrough.messageId}')`,
    );
  }
  return lines.join('\n');
}

// --- data gathering + the three commands ---------------------------------------------

/** The row this account's dreams continue from. */
async function readWatermark(
  db: Db,
  account: Account,
): Promise<{ id: string; createdAt: Date; messageId: string } | null> {
  const rows = await db
    .select()
    .from(dreamState)
    .where(inArray(dreamState.id, [account.id, ...(account.role === 'owner' ? [GLOBAL] : [])]));
  const row = rows.find((r) => r.id === account.id) ?? rows[0];
  return row
    ? {
        id: row.id,
        createdAt: row.coveredThroughCreatedAt,
        messageId: row.coveredThroughMessageId,
      }
    : null;
}

/**
 * PRECISION RULE: Postgres timestamps carry MICROSECONDS; a JS `Date` truncates to
 * milliseconds. A tuple that round-trips through JS compares LOWER than the stored value,
 * so the covered/boundary row itself would leak back into every span/window. Every tuple
 * comparison against a stored watermark therefore happens IN SQL against the source row
 * (subquery), and every watermark write copies the tuple in SQL — never through a Date.
 */
const dreamWatermarkTuple = (id: string) =>
  sql`(SELECT ${dreamState.coveredThroughCreatedAt}, ${dreamState.coveredThroughMessageId} FROM ${dreamState} WHERE ${dreamState.id} = ${id})`;

const compactionTupleById = (id: string) =>
  sql`(SELECT ${threadCompactions.boundaryCreatedAt}, ${threadCompactions.boundaryMessageId} FROM ${threadCompactions} WHERE ${threadCompactions.id} = ${id})`;

const messageTuple = (threadId: string, messageId: string) =>
  sql`(SELECT ${messages.createdAt}, ${messages.messageId} FROM ${messages} WHERE ${messages.threadId} = ${threadId} AND ${messages.messageId} = ${messageId})`;

async function latestCompactionRow(db: Db, threadId: string) {
  const rows = await db
    .select()
    .from(threadCompactions)
    .where(eq(threadCompactions.threadId, threadId))
    .orderBy(desc(threadCompactions.seq))
    .limit(1);
  return rows[0] ?? null;
}

/** What this account's next dream would read: its own conversations, past the watermark. */
function unread(
  db: Db,
  config: SunnyConfig,
  account: Account,
  watermark: { id: string } | null,
  now: Date,
) {
  return and(
    inArray(messages.threadId, threadsOf(db, account.id)),
    lte(messages.createdAt, new Date(now.getTime() - config.dream.marginMinutes * 60_000)),
    // Compared against the STORED tuple in SQL (see the precision rule above) — a
    // JS-roundtripped Date would re-include the covered-through row forever.
    watermark
      ? sql`(${messages.createdAt}, ${messages.messageId}) > ${dreamWatermarkTuple(watermark.id)}`
      : undefined,
  );
}

/** Whether there is nothing for this account to dream about, so its run can be skipped. */
export async function isIdle(
  db: Db,
  config: SunnyConfig,
  account: Account,
  now: Date = new Date(),
): Promise<boolean> {
  const watermark = await readWatermark(db, account);
  const rows = await db
    .select({ id: messages.messageId })
    .from(messages)
    .where(unread(db, config, account, watermark, now))
    .limit(1);
  return rows.length === 0;
}

/** Gather + render the dream digest. `now` is injectable for tests. */
export async function digest(
  db: Db,
  config: SunnyConfig,
  account: Account,
  now: Date = new Date(),
): Promise<string> {
  const scope: Scope = { kind: 'account', account };
  const watermark = await readWatermark(db, account);
  const freshCutoff = new Date(now.getTime() - config.dream.marginMinutes * 60_000);
  const span = await db
    .select()
    .from(messages)
    .where(unread(db, config, account, watermark, now))
    .orderBy(asc(messages.createdAt), asc(messages.messageId))
    .limit(SPAN_ROW_LIMIT);

  // Char-cap the span oldest-first (a first dream can face weeks of backlog): estimate
  // each row's rendered footprint and stop once the digest budget is spent. Everything
  // included is coverable; `coveredThrough` is the newest included row.
  let budget = config.dream.digestMaxChars;
  const included: typeof span = [];
  for (const row of span) {
    const cost = Math.min(row.text.length, ROW_TEXT_MAX_CHARS) + 200;
    if (budget - cost < 0 && included.length > 0) break;
    budget -= cost;
    included.push(row);
  }
  const partial = included.length < span.length || span.length === SPAN_ROW_LIMIT;

  const byThread = new Map<string, typeof included>();
  for (const row of included) {
    const list = byThread.get(row.threadId) ?? [];
    list.push(row);
    byThread.set(row.threadId, list);
  }

  const directory = accountsOf(config);
  const threads: ThreadSection[] = [];
  for (const [threadId, rows] of byThread) {
    const compaction = await latestCompactionRow(db, threadId);
    // The boundary suggestion looks at the thread's WHOLE uncompacted tail (fresh rows
    // included — they count toward the tail but can't be boundaries).
    const tailConds = [eq(messages.threadId, threadId)];
    if (compaction) {
      tailConds.push(
        sql`(${messages.createdAt}, ${messages.messageId}) > ${compactionTupleById(compaction.id)}`,
      );
    }
    const tail = await db
      .select({
        messageId: messages.messageId,
        createdAt: messages.createdAt,
        role: messages.role,
        text: messages.text,
        payload: messages.payload,
      })
      .from(messages)
      .where(and(...tailConds))
      .orderBy(desc(messages.createdAt), desc(messages.messageId))
      .limit(BOUNDARY_SCAN_LIMIT);
    const suggestion = suggestBoundary(
      tail.map((r) => ({
        messageId: r.messageId,
        createdAt: r.createdAt,
        role: r.role,
        tokens: estimateRowTokens(r),
      })),
      config.windowTailTokenTarget,
      freshCutoff,
    );
    threads.push({
      threadId,
      rows: rows.map((r) => ({
        threadId: r.threadId,
        messageId: r.messageId,
        role: r.role,
        senderId: r.senderId,
        senderName: r.senderName,
        isThem:
          (r.isOwner && account.id === OWNER_ACCOUNT_ID) ||
          r.senderId === account.id ||
          directory.byIdentity(r.senderId)?.id === account.id,
        text: r.text,
        payload: r.payload,
        createdAt: r.createdAt,
      })),
      priorSummary: compaction
        ? { summary: compaction.summary, boundaryCreatedAt: compaction.boundaryCreatedAt }
        : null,
      suggestion,
      shared: isGroupThreadId(threadId),
    });
  }

  const last = included[included.length - 1];
  const input: DigestInput = {
    now,
    watermark,
    threads,
    indexLint: lintIndexFromDisk(config, scope),
    partial,
    coveredThrough: last
      ? { threadId: last.threadId, messageId: last.messageId, createdAt: last.createdAt }
      : null,
    tokenTarget: config.windowTailTokenTarget,
  };
  return renderDigest(input, pathNamer(config, scope));
}

export interface CompactArgs {
  threadId: string;
  /** The boundary row's message id (its `(created_at, message_id)` tuple is derived). */
  boundaryMessageId: string;
  summary: string;
}

/**
 * Write one thread's compaction summary — after the FULL validation matrix (design
 * decision 4). Every refusal throws `CliError` with a reason the model can correct from.
 */
export async function compact(
  db: Db,
  config: SunnyConfig,
  account: Account,
  args: CompactArgs,
  now: Date = new Date(),
): Promise<string> {
  const { threadId, boundaryMessageId } = args;
  const summary = args.summary.trim();

  if (threadId.startsWith('subagent:')) {
    throw new CliError(
      `refused: ${threadId} is an internal subagent inbox — only real conversation threads are compacted.`,
    );
  }
  // Like a thread that doesn't exist: nothing here says whose it is.
  if (isGroupThreadId(threadId) || (await accountOfThread(db, config, threadId))?.id !== account.id)
    throw new CliError(`refused: there is no private conversation ${threadId} to compact.`);
  if (!summary) throw new CliError('refused: the summary is empty.');
  if (summary.length > config.dream.summaryMaxChars) {
    throw new CliError(
      `refused: summary is ${summary.length} chars, over the ${config.dream.summaryMaxChars} cap — tighten it and retry.`,
    );
  }

  const boundaryRows = await db
    .select()
    .from(messages)
    .where(and(eq(messages.threadId, threadId), eq(messages.messageId, boundaryMessageId)))
    .limit(1);
  const boundary = boundaryRows[0];
  if (!boundary) {
    throw new CliError(
      `refused: no message with id "${boundaryMessageId}" exists in thread ${threadId} — use an [id:…] from the digest.`,
    );
  }

  const freshCutoff = new Date(now.getTime() - config.dream.marginMinutes * 60_000);
  if (boundary.createdAt > freshCutoff) {
    throw new CliError(
      `refused: boundary row is newer than the ${config.dream.marginMinutes}-minute freshness margin — pick an older boundary.`,
    );
  }

  // THE load-bearing guard: a covered-but-unanswered user message would keep
  // `hasUnansweredInbound` true forever while never appearing in any window → the router
  // re-runs the thread in a hot loop. Never compact what a turn still owes an answer.
  // The at-or-before comparison happens in SQL against the boundary row itself (precision
  // rule) — a JS-truncated Date would let an unanswered BOUNDARY row slip past the guard.
  const boundaryTuple = messageTuple(threadId, boundaryMessageId);
  const unanswered = await db
    .select({ messageId: messages.messageId })
    .from(messages)
    .where(
      and(
        eq(messages.threadId, threadId),
        eq(messages.role, 'user'),
        isNull(messages.processedAt),
        sql`(${messages.createdAt}, ${messages.messageId}) <= ${boundaryTuple}`,
      ),
    )
    .limit(1);
  if (unanswered.length > 0) {
    throw new CliError(
      `refused: an unanswered user message (id ${unanswered[0]!.messageId}) is at-or-before this boundary — ` +
        `compacting would hide it from the turn that must answer it. Pick an earlier boundary or skip this thread.`,
    );
  }

  const current = await latestCompactionRow(db, threadId);
  if (current) {
    // Full-precision tuple comparison in SQL (precision rule + DB collation on ties).
    const cmp = await db.execute<{ backward: boolean }>(sql`
      SELECT (b.created_at, b.message_id) < (c.boundary_created_at, c.boundary_message_id) AS backward
      FROM ${messages} b, ${threadCompactions} c
      WHERE b.thread_id = ${threadId} AND b.message_id = ${boundaryMessageId} AND c.id = ${current.id}
    `);
    if (cmp.rows[0]?.backward) {
      throw new CliError(
        `refused: boundary is older than the thread's current watermark (${current.boundaryCreatedAt.toISOString()} [id:${current.boundaryMessageId}]) — compaction only moves forward.`,
      );
    }
  }

  // INSERT … SELECT so the stored boundary tuple is copied at FULL precision from the
  // boundary row (never through a millisecond-truncated JS Date — the boundary row would
  // otherwise replay in every window while also being covered by the summary).
  await db.execute(sql`
    INSERT INTO ${threadCompactions} (thread_id, boundary_created_at, boundary_message_id, summary)
    SELECT ${threadId}, ${messages.createdAt}, ${messages.messageId}, ${summary}
    FROM ${messages}
    WHERE ${messages.threadId} = ${threadId} AND ${messages.messageId} = ${boundaryMessageId}
  `);
  return (
    `ok: compacted ${threadId} through ${boundary.createdAt.toISOString()} [id:${boundary.messageId}] ` +
    `(summary ${summary.length} chars). Raw rows are untouched; the window now replays this summary + the tail.`
  );
}

export interface AdvanceArgs {
  threadId: string;
  messageId: string;
}

/** Move this account's watermark to a covered-through row (forward-only). */
export async function advance(db: Db, account: Account, args: AdvanceArgs): Promise<string> {
  const rows = await db
    .select()
    .from(messages)
    .where(
      and(
        eq(messages.threadId, args.threadId),
        eq(messages.messageId, args.messageId),
        inArray(messages.threadId, threadsOf(db, account.id)),
      ),
    )
    .limit(1);
  const row = rows[0];
  if (!row) {
    throw new CliError(
      `refused: no message with id "${args.messageId}" in thread ${args.threadId} — use the exact advance command the digest printed.`,
    );
  }
  const current = await readWatermark(db, account);
  if (current) {
    // Full-precision tuple comparison in SQL (precision rule).
    const cmp = await db.execute<{ backward: boolean }>(sql`
      SELECT (m.created_at, m.message_id) < (d.covered_through_created_at, d.covered_through_message_id) AS backward
      FROM ${messages} m, ${dreamState} d
      WHERE m.thread_id = ${args.threadId} AND m.message_id = ${args.messageId} AND d.id = ${current.id}
    `);
    if (cmp.rows[0]?.backward) {
      throw new CliError(
        `refused: that row is behind the current watermark (${current.createdAt.toISOString()} [id:${current.messageId}]) — the watermark only moves forward.`,
      );
    }
  }
  // INSERT … SELECT copies the covered-through tuple at FULL precision from the source
  // row (precision rule) — an upsert built from a JS Date would leave the covered row
  // permanently "newer than the watermark" and re-digested every dream.
  await db.execute(sql`
    INSERT INTO ${dreamState} (id, covered_through_created_at, covered_through_message_id, updated_at)
    SELECT ${account.id}, ${messages.createdAt}, ${messages.messageId}, now()
    FROM ${messages}
    WHERE ${messages.threadId} = ${args.threadId} AND ${messages.messageId} = ${args.messageId}
    ON CONFLICT (id) DO UPDATE SET
      covered_through_created_at = EXCLUDED.covered_through_created_at,
      covered_through_message_id = EXCLUDED.covered_through_message_id,
      updated_at = EXCLUDED.updated_at
  `);
  return `ok: dream watermark advanced to ${row.createdAt.toISOString()} [id:${row.messageId}].`;
}
