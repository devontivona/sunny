import {
  and,
  asc,
  desc,
  eq,
  getTableColumns,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  notInArray,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import type { Scope } from '../accounts/scope.js';
import { claimThread, threadsOf } from '../accounts/threads.js';
import type { Db } from '../db/client.js';
import {
  messages,
  outboundDeliveries,
  outboundStatusEvents,
  threadCompactions,
  type OutboundDeliveryRow,
  type ThreadCompactionRow,
} from '../db/schema.js';
import { attachmentRefsOf, type AttachmentRef, type OutboundMediaResult } from './media.js';
import { sanitizePgJson, sanitizePgText } from './sanitize.js';
import { isGroupThreadId } from './threadId.js';
import { normalize } from './auth.js';
import type { Attachment, ChannelEvent } from './types.js';
import { RELAY_SENDER, type Relay } from '../untrusted.js';

/**
 * Sunny's self-owned conversation store (messaging-gateway D-MG2), backed by
 * Postgres (durable-execution D-DE4). Holds a durable archive of every inbound
 * and outbound message; the agent reads a bounded recent window verbatim and
 * recalls older history by full-text keyword search (agent-memory: keyword
 * recall). Promoted from the Phase-1 in-memory store.
 */
export interface StoredMessage {
  messageId: string;
  threadId: string;
  role: 'user' | 'assistant';
  senderId: string;
  senderName?: string;
  text: string;
  /** Rich AI SDK `UIMessage` for this turn (D-MG9); null on legacy rows. */
  payload: unknown;
  timestamp: Date;
  isOwner: boolean;
}

/**
 * Inbound user message as a `UIMessage` (D-MG9): one text part plus a
 * `data-attachment` part per persisted attachment (D-MM1). The parts carry only
 * a disk REFERENCE, never the bytes — so history replay re-reads from disk
 * instead of re-billing the bytes as tokens or re-fetching an expired URL.
 */
function userPayload(event: ChannelEvent, refs: AttachmentRef[]): unknown {
  return {
    id: event.messageId,
    role: 'user',
    parts: [
      { type: 'text', text: event.text },
      ...refs.map((ref, i) => ({
        type: 'data-attachment',
        id: `${event.messageId}-${i}`,
        data: ref,
      })),
    ],
    metadata: { createdAt: event.timestamp.toISOString() },
  };
}

/**
 * A standalone outbound send (proactive / Tier-2) as a `UIMessage` (D-MG9).
 * Represented as a `send_message` tool call so it reads the same as a
 * conversational send in history (reinforces "speaking == send_message").
 */
function assistantSendPayload(id: string, text: string, media?: OutboundMediaResult): unknown {
  return {
    id,
    role: 'assistant',
    parts: [
      {
        type: 'tool-send_message',
        toolCallId: `send-${id}`,
        state: 'output-available',
        input: { text, ...(media && 'url' in media ? { image: media.url } : {}) },
        // The tool output carries the durable/external media ref (D-MM5/9) so the
        // dashboard can render a standalone send's image (D-MM9).
        output: media ? { status: 'delivered', media } : 'delivered',
      },
    ],
    metadata: { createdAt: new Date().toISOString() },
  };
}

/** What went out through a channel: Sunny's own words, and messages passed on. */
const SENT = or(eq(messages.role, 'assistant'), eq(messages.senderId, RELAY_SENDER));

export class ConversationStore {
  constructor(
    private readonly db: Db,
    private readonly windowSize: number,
    /** Post-watermark verbatim-tail row cap for COMPACTED threads (context-lifecycle);
     *  threads with no compaction row keep the legacy `windowSize` behavior. */
    private readonly compactedWindowMaxRows: number = 120,
    /** Window-start step (prompt-cache stability). The window's FIRST row only advances in
     *  jumps of this many rows, so the history prefix stays byte-identical across turns and
     *  re-reads at cached price; the window then holds between `cap - step + 1` and `cap` rows
     *  (the cap stays a hard ceiling). Clamped to a quarter of the cap. `1` = legacy behavior
     *  (pure sliding window — every new message shifts the start and misses the cache). */
    private readonly windowStepRows: number = 1,
  ) {}

  /** Record whose conversation a thread is, before anything is kept in it. False when it is already
   *  someone else's. */
  async claim(threadId: string, accountIds: string[]): Promise<boolean> {
    for (const id of accountIds) if (!(await claimThread(this.db, threadId, id))) return false;
    return accountIds.length > 0;
  }

  /**
   * Persist an inbound (user) message. Returns `true` if newly inserted, `false`
   * if it was a duplicate (same channel + message id) — i.e. a webhook retry
   * (durable-execution D-DE1: inbound dedup).
   */
  async appendInbound(event: ChannelEvent, refs: AttachmentRef[] = []): Promise<boolean> {
    const inserted = await this.db
      .insert(messages)
      .values({
        channel: event.channel,
        threadId: event.threadId,
        messageId: event.messageId,
        role: 'user',
        senderId: event.senderId,
        senderName: event.senderName ?? null,
        // Sanitize NUL / lone surrogates: Postgres rejects them in text/jsonb, and an
        // inbound (or its attachment refs) can carry either. The broad write-boundary backstop.
        text: sanitizePgText(event.text),
        payload: sanitizePgJson(userPayload(event, refs)),
        isOwner: event.isOwner,
        timestamp: event.timestamp,
      })
      .onConflictDoNothing({ target: [messages.channel, messages.messageId] })
      .returning({ id: messages.id });
    return inserted.length > 0;
  }

  /** Mark an inbound message's turn as completed (durable-execution D-DE1). */
  async markProcessed(channel: string, messageId: string): Promise<void> {
    await this.db
      .update(messages)
      .set({ processedAt: new Date() })
      .where(and(eq(messages.channel, channel), eq(messages.messageId, messageId)));
  }

  /**
   * Mark a precise set of inbound messages processed in one statement (durable-main-loop
   * D5). The durable conversational run marks exactly the user messages it answered this
   * turn — the window it read plus any steers folded mid-turn — so a message that lands in
   * the gap between answering and marking stays unprocessed and is picked up next turn
   * (rather than being marked answered when it wasn't). A no-op on an empty id list.
   */
  async markProcessedMany(channel: string, messageIds: string[]): Promise<void> {
    if (messageIds.length === 0) return;
    await this.db
      .update(messages)
      .set({ processedAt: new Date() })
      .where(and(eq(messages.channel, channel), inArray(messages.messageId, messageIds)));
  }

  /**
   * Mark a thread's inbound messages answered — scoped by `threadId` (which is channel-specific),
   * so it works for ANY channel without the caller knowing the channel. Used by the durable turn,
   * whose `messageIds` already come from thread-scoped reads (`windowUserIds`/`unansweredSteers`).
   * (`hasUnansweredInbound` keys off `threadId` only, so a channel-mismatched mark leaves the
   * message perpetually unanswered → a re-run loop; this avoids that.) A no-op on an empty list.
   */
  async markAnsweredForThread(threadId: string, messageIds: string[]): Promise<void> {
    if (messageIds.length === 0) return;
    await this.db
      .update(messages)
      .set({ processedAt: new Date() })
      .where(and(eq(messages.threadId, threadId), inArray(messages.messageId, messageIds)));
  }

  /**
   * Whether this thread has any inbound (user) message still awaiting a reply
   * (durable-main-loop D5). The durable per-thread run uses this as its idempotency
   * gate: it answers the window only while unanswered inbound exists, so a hook
   * wake that carries nothing new (e.g. a steer already folded into the prior turn)
   * does not trigger a redundant turn.
   */
  async hasUnansweredInbound(threadId: string): Promise<boolean> {
    const [row] = await this.db
      .select({ id: messages.messageId })
      .from(messages)
      .where(
        and(
          eq(messages.threadId, threadId),
          eq(messages.role, 'user'),
          isNull(messages.processedAt),
        ),
      )
      .limit(1);
    return !!row;
  }

  /**
   * Unanswered (unprocessed) user messages on a thread, EXCLUDING a given set of ids,
   * oldest-first (durable-main-loop, mid-turn steering). The durable run calls this from
   * `prepareStep` to fold messages that arrived MID-TURN into the in-flight turn's next
   * model step — passing the turn's already-in-prompt window ids + already-folded ids as
   * `excludeIds`, so only genuinely new arrivals come back. Reading from the store (the
   * durable source of truth the gateway persists to on arrival) keeps folding deterministic
   * inside a `'use step'` and avoids a concurrent hook consumer (which would race the
   * between-turn `await hook`). Capped at the window size.
   */
  async unansweredSteers(threadId: string, excludeIds: string[]): Promise<StoredMessage[]> {
    const conds = [
      eq(messages.threadId, threadId),
      eq(messages.role, 'user'),
      isNull(messages.processedAt),
    ];
    if (excludeIds.length > 0) conds.push(notInArray(messages.messageId, excludeIds));
    const rows = await this.db
      .select()
      .from(messages)
      .where(and(...conds))
      .orderBy(asc(messages.createdAt))
      .limit(this.windowSize);
    // FULL rows (multipart-coalesce v2): the fold converts steers through the SAME
    // `toModelMessages` pipeline as the prompt window, so a mid-turn image folds as a real
    // image part instead of being dropped by a text-only fold.
    return rows.map((r) => ({
      messageId: r.messageId,
      threadId: r.threadId,
      role: r.role as 'user' | 'assistant',
      senderId: r.senderId,
      senderName: r.senderName ?? undefined,
      text: r.text,
      payload: r.payload,
      timestamp: r.timestamp,
      isOwner: r.isOwner,
    }));
  }

  /** The message ids of this thread's recent window, oldest-first (durable-main-loop
   *  D5) — the user-message ids the durable run marks processed after answering.
   *  Derived FROM `recentWindow` (not a parallel query) so the id set can never diverge
   *  from the prompt window's rows (R6) — including the compaction-overlay path, where
   *  the window is the post-watermark tail only. */
  async windowUserIds(threadId: string): Promise<string[]> {
    const window = await this.recentWindow(threadId);
    return window.filter((m) => m.role === 'user').map((m) => m.messageId);
  }

  /**
   * Inbound messages received but never marked processed (e.g. the process died
   * mid-turn). Re-run on startup so a reboot-before-reply still gets answered.
   */
  async findUnprocessedInbound(): Promise<ChannelEvent[]> {
    const rows = await this.db
      .select()
      .from(messages)
      .where(and(eq(messages.role, 'user'), isNull(messages.processedAt)))
      .orderBy(asc(messages.createdAt));
    return rows.map((r) => ({
      channel: r.channel,
      threadId: r.threadId,
      messageId: r.messageId,
      senderId: r.senderId,
      senderName: r.senderName ?? undefined,
      text: r.text,
      // Reconstruct attachments from the persisted payload refs (D-MM1/2): the
      // bytes are already on disk, so the replayed event reflects them rather
      // than dropping them to []. fetchData is omitted — nothing to re-fetch.
      attachments: refToAttachment(r.payload),
      timestamp: r.timestamp,
      isGroup: isGroupThreadId(r.threadId),
      isOwner: r.isOwner,
    }));
  }

  /**
   * Persist a standalone outbound (assistant) message — proactive sends and
   * Tier-2 job/scheduled deliveries. Conversational turns use `appendTurn`
   * instead (one row per turn; D-MG9).
   */
  async appendOutbound(
    threadId: string,
    messageId: string,
    text: string,
    channel = 'imessage',
    media?: OutboundMediaResult,
  ): Promise<void> {
    const id = messageId || randomUUID();
    await this.db
      .insert(messages)
      .values({
        channel,
        threadId,
        messageId: id,
        role: 'assistant',
        senderId: 'sunny',
        senderName: 'Sunny',
        text: sanitizePgText(text),
        payload: sanitizePgJson(assistantSendPayload(id, text, media)),
        isOwner: false,
        timestamp: new Date(),
      })
      // Idempotent on a durable-step retry (D-DE1): a replayed send that re-inserts the same
      // (channel, messageId) is a no-op, matching `appendInbound` — never a constraint throw.
      .onConflictDoNothing({ target: [messages.channel, messages.messageId] });
  }

  /**
   * Record a message someone had Sunny pass on, in the recipient's history. Theirs, so not Sunny's
   * words; and already dealt with, so it never starts a turn or joins one as a request.
   */
  async appendRelay(
    threadId: string,
    input: {
      messageId: string;
      channel: string;
      relay: Relay;
      /** As it was delivered, label and all. */
      wire: string;
      files: AttachmentRef[];
    },
  ): Promise<void> {
    const { messageId, channel, relay, wire, files } = input;
    const now = new Date();
    const payload = {
      id: messageId,
      role: 'user',
      parts: [
        { type: 'data-relay', data: relay },
        ...files.map((data, i) => ({ type: 'data-attachment', id: `${messageId}-${i}`, data })),
      ],
      metadata: { createdAt: now.toISOString() },
    };
    await this.db
      .insert(messages)
      .values({
        channel,
        threadId,
        messageId,
        role: 'user',
        senderId: RELAY_SENDER,
        senderName: relay.from.name,
        text: sanitizePgText(wire),
        payload: sanitizePgJson(payload),
        isOwner: false,
        timestamp: now,
        processedAt: now,
      })
      .onConflictDoNothing({ target: [messages.channel, messages.messageId] });
  }

  /**
   * Persist one conversational assistant turn as a single row (D-MG9): the rich
   * `UIMessage` `payload` (scratch + all tool parts incl. every `send_message`)
   * for verbatim replay, plus the flattened `text` projection for recall.
   */
  async appendTurn(
    threadId: string,
    payload: unknown,
    text: string,
    channel = 'imessage',
  ): Promise<void> {
    await this.db.insert(messages).values({
      channel,
      threadId,
      messageId: randomUUID(),
      role: 'assistant',
      senderId: 'sunny',
      senderName: 'Sunny',
      // A turn's payload can embed tool output (e.g. a file_read of a binary) that carries
      // NUL bytes Postgres rejects; sanitize both projections at the write boundary (D-MG9).
      text: sanitizePgText(text),
      payload: sanitizePgJson(payload),
      isOwner: false,
      timestamp: new Date(),
    });
  }

  // --- outbound delivery tracking (delivery-status-tracking, 2026-07-07) -----------------

  /** Record a tracked outbound text send, keyed by Sendblue's `message_handle`. Best-effort
   *  at the call site — a tracking failure must never fail the send. */
  async registerOutboundDelivery(handle: string, threadId: string, text: string): Promise<void> {
    await this.db
      .insert(outboundDeliveries)
      .values({ messageHandle: handle, threadId, text: sanitizePgText(text) })
      .onConflictDoNothing();
  }

  /** Record one Sendblue outbound status callback with Sendblue's own timestamps. */
  async recordOutboundStatusEvent(
    handle: string,
    status: string,
    sentAt: Date | null,
    updatedAt: Date | null,
  ): Promise<void> {
    await this.db.insert(outboundStatusEvents).values({
      messageHandle: handle,
      status,
      sendblueSentAt: sentAt,
      sendblueUpdatedAt: updatedAt,
    });
  }

  /** Look up a tracked send by its current handle (tracker dispatch + tests). */
  async outboundDeliveryByHandle(handle: string): Promise<OutboundDeliveryRow | null> {
    const rows = await this.db
      .select()
      .from(outboundDeliveries)
      .where(eq(outboundDeliveries.messageHandle, handle))
      .limit(1);
    return rows[0] ?? null;
  }

  /**
   * Record a success-ish status (DELIVERED/READ/SENT) for a tracked send, matching any handle
   * the message was ever sent under. Ends any pending retry. Returns the row as it was BEFORE,
   * so the caller can tell a late delivery from a normal one; null for an unknown handle.
   */
  async markOutboundDelivered(
    handle: string,
    rawStatus: string,
  ): Promise<OutboundDeliveryRow | null> {
    return this.db.transaction(async (tx) => {
      const [before] = await tx
        .select()
        .from(outboundDeliveries)
        .where(
          or(
            eq(outboundDeliveries.messageHandle, handle),
            sql`${handle} = any(${outboundDeliveries.earlierHandles})`,
          ),
        )
        .limit(1)
        .for('update');
      if (!before) return null;
      await tx
        .update(outboundDeliveries)
        .set({ status: 'delivered', lastStatus: rawStatus, retryAt: null, updatedAt: new Date() })
        .where(eq(outboundDeliveries.id, before.id));
      return before;
    });
  }

  /**
   * Claim a failed send for a retry due at `retryAt`: atomically `sent` → `retrying`. Null when
   * this callback lost the race (a duplicate for the same handle), the handle is unknown or
   * superseded, or the message already arrived or was given up on. The conditional UPDATE is
   * the dedupe: only ONE callback per handle can claim.
   */
  async claimOutboundRetry(
    handle: string,
    rawStatus: string,
    retryAt: Date,
  ): Promise<OutboundDeliveryRow | null> {
    const rows = await this.db
      .update(outboundDeliveries)
      .set({ status: 'retrying', lastStatus: rawStatus, retryAt, updatedAt: new Date() })
      .where(
        and(eq(outboundDeliveries.messageHandle, handle), eq(outboundDeliveries.status, 'sent')),
      )
      .returning();
    return rows[0] ?? null;
  }

  /** Bring a pending retry forward to `retryAt`. Null when none is pending, or it is due sooner. */
  async expediteOutboundRetry(
    handle: string,
    rawStatus: string,
    retryAt: Date,
  ): Promise<OutboundDeliveryRow | null> {
    const rows = await this.db
      .update(outboundDeliveries)
      .set({ lastStatus: rawStatus, retryAt, updatedAt: new Date() })
      .where(
        and(
          eq(outboundDeliveries.messageHandle, handle),
          eq(outboundDeliveries.status, 'retrying'),
          gt(outboundDeliveries.retryAt, retryAt),
        ),
      )
      .returning();
    return rows[0] ?? null;
  }

  /**
   * Take the retry scheduled for exactly `retryAt`, once. Null when it no longer stands: the
   * message arrived meanwhile, or the retry was moved to another time.
   */
  async takeDueOutboundRetry(id: string, retryAt: Date): Promise<OutboundDeliveryRow | null> {
    const rows = await this.db
      .update(outboundDeliveries)
      .set({ retryAt: null, updatedAt: new Date() })
      .where(
        and(
          eq(outboundDeliveries.id, id),
          eq(outboundDeliveries.status, 'retrying'),
          eq(outboundDeliveries.retryAt, retryAt),
        ),
      )
      .returning();
    return rows[0] ?? null;
  }

  /** Retries still scheduled, for picking up after a restart. */
  async pendingOutboundRetries(): Promise<OutboundDeliveryRow[]> {
    return this.db
      .select()
      .from(outboundDeliveries)
      .where(and(eq(outboundDeliveries.status, 'retrying'), isNotNull(outboundDeliveries.retryAt)));
  }

  /**
   * A resend went out: re-key the row to the NEW handle, keep the old one, and await its status.
   * If the old send was delivered while the resend was in flight, the row stays `delivered`.
   */
  async completeOutboundRetry(id: string, newHandle: string): Promise<void> {
    await this.db
      .update(outboundDeliveries)
      .set({
        earlierHandles: sql`array_append(${outboundDeliveries.earlierHandles}, ${outboundDeliveries.messageHandle})`,
        messageHandle: newHandle,
        attempts: sql`${outboundDeliveries.attempts} + 1`,
        status: sql`case when ${outboundDeliveries.status} = 'retrying' then 'sent' else ${outboundDeliveries.status} end`,
        updatedAt: new Date(),
      })
      .where(eq(outboundDeliveries.id, id));
  }

  /** Give up on a message. Null when it already arrived or was already given up on. */
  async markOutboundFailed(id: string, rawStatus: string): Promise<OutboundDeliveryRow | null> {
    const rows = await this.db
      .update(outboundDeliveries)
      .set({ status: 'failed', lastStatus: rawStatus, retryAt: null, updatedAt: new Date() })
      .where(
        and(
          eq(outboundDeliveries.id, id),
          notInArray(outboundDeliveries.status, ['failed', 'delivered']),
        ),
      )
      .returning();
    return rows[0] ?? null;
  }

  /**
   * History honesty for a terminally-failed send (the phantom-send fix): find the persisted
   * assistant row that carried `failedText` and mark it undelivered — `metadata.delivered:
   * 'failed'` plus a `data-delivery-failure` part that read-time rendering turns into a
   * bracketed note, so future turns KNOW the person never saw that text (instead of
   * "waiting" on a reply to a message that never arrived). Returns false when no row
   * matched (e.g. a persist:false send whose turn row hasn't landed yet — callers log).
   */
  async markTurnUndelivered(threadId: string, failedText: string, note: string): Promise<boolean> {
    const rows = await this.db
      .select()
      .from(messages)
      .where(and(eq(messages.threadId, threadId), SENT))
      .orderBy(desc(messages.createdAt))
      .limit(5);
    const needle = sanitizePgText(failedText).trim();
    const row = rows.find((r) => (r.text ?? '').includes(needle));
    if (!row) return false;

    const payload = (row.payload ?? {}) as {
      metadata?: Record<string, unknown>;
      parts?: unknown[];
    };
    const patched = {
      ...payload,
      metadata: { ...(payload.metadata ?? {}), delivered: 'failed' },
      parts: [
        ...(payload.parts ?? []),
        // `was` lets clearTurnUndelivered put the original value back if the text turns up.
        {
          type: 'data-delivery-failure',
          data: { note, was: payload.metadata?.delivered ?? null },
        },
      ],
    };
    await this.db
      .update(messages)
      .set({
        payload: sanitizePgJson(patched),
        text: sanitizePgText(`${row.text ?? ''}\n[${note}]`),
      })
      .where(eq(messages.id, row.id));
    return true;
  }

  /**
   * Undo {@link markTurnUndelivered} for a text that arrived after all. Returns false when no
   * marked row carries it (it was never marked, which is the usual case).
   */
  async clearTurnUndelivered(threadId: string, deliveredText: string): Promise<boolean> {
    const rows = await this.db
      .select()
      .from(messages)
      .where(
        and(
          eq(messages.threadId, threadId),
          SENT,
          sql`${messages.payload}->'metadata'->>'delivered' = 'failed'`,
        ),
      )
      .orderBy(desc(messages.createdAt))
      .limit(20);
    const needle = sanitizePgText(deliveredText).trim();
    const row = rows.find((r) => (r.text ?? '').includes(needle));
    if (!row) return false;

    const payload = row.payload as {
      metadata: Record<string, unknown>;
      parts?: { type: string; data?: { note?: string; was?: unknown } }[];
    };
    const parts = payload.parts ?? [];
    const failure = parts.find((p) => p.type === 'data-delivery-failure')?.data;
    const { delivered: _failed, ...metadata } = payload.metadata;
    // Rows marked before `was` existed: a text went out, so 'text' is what it said.
    const was = failure?.was === undefined ? 'text' : failure.was;
    await this.db
      .update(messages)
      .set({
        payload: sanitizePgJson({
          ...payload,
          metadata: was === null ? metadata : { ...metadata, delivered: was },
          parts: parts.filter((p) => p.type !== 'data-delivery-failure'),
        }),
        text: failure?.note ? row.text.replace(`\n[${failure.note}]`, '') : row.text,
      })
      .where(eq(messages.id, row.id));
    return true;
  }

  /**
   * Find the most recent direct-message thread a given identity has appeared in (multiplayer-family:
   * relayed sends). Used to address "text Kate…" to the existing DM rather than constructing a new
   * thread id. Matches on the normalized identity, scans recent inbound, and skips group threads.
   * Returns null if the identity has no prior DM.
   */
  async findDmThreadForSender(identity: string): Promise<string | null> {
    const norm = normalize(identity);
    const rows = await this.db
      .select({ threadId: messages.threadId, senderId: messages.senderId })
      .from(messages)
      .where(eq(messages.role, 'user'))
      .orderBy(desc(messages.createdAt))
      .limit(500);
    for (const r of rows) {
      // The text thread; `proactiveThread` decides whether the app gets the message instead.
      if (isGroupThreadId(r.threadId) || r.threadId.startsWith('app:')) continue;
      if (normalize(r.senderId) === norm) return r.threadId;
    }
    return null;
  }

  /**
   * The thread's LATEST compaction summary, or null when it has never been compacted
   * (context-lifecycle). `seq` (strict insert order) picks the winner — `dream compact`
   * validates monotonic boundaries, so the newest row always covers the most.
   */
  async latestCompaction(threadId: string): Promise<ThreadCompactionRow | null> {
    const rows = await this.db
      .select()
      .from(threadCompactions)
      .where(eq(threadCompactions.threadId, threadId))
      .orderBy(desc(threadCompactions.seq))
      .limit(1);
    return rows[0] ?? null;
  }

  /**
   * Return the recent window for a thread, oldest-first. Watermark-aware
   * (context-lifecycle): when the thread has a compaction summary, the window is the
   * verbatim rows STRICTLY AFTER the boundary tuple (capped at `compactedWindowMaxRows`,
   * overflow falling off oldest-first exactly like the legacy window); the summary itself
   * is prepended at prompt-assembly time (`loadPending`), never as a synthetic row. With
   * no compaction row this is the legacy fixed-row window — deploy day changes nothing.
   */
  async recentWindow(threadId: string): Promise<StoredMessage[]> {
    const compaction = await this.latestCompaction(threadId);
    const conds = [eq(messages.threadId, threadId)];
    if (compaction) {
      // Row-value comparison on the SAME (created_at, message_id) tuple the ordering uses,
      // so covered vs replayed is exact: no overlap, no gap (design decision 7). Compared
      // against the STORED tuple via subquery: Postgres keeps microseconds, a JS Date only
      // milliseconds — binding the JS-roundtripped value would leak the boundary row back
      // into the window (covered by the summary AND replayed verbatim).
      conds.push(
        sql`(${messages.createdAt}, ${messages.messageId}) > (SELECT tc.boundary_created_at, tc.boundary_message_id FROM ${threadCompactions} tc WHERE tc.id = ${compaction.id})`,
      );
    }
    const cap = compaction ? this.compactedWindowMaxRows : this.windowSize;
    const step = Math.max(1, Math.min(this.windowStepRows, Math.floor(cap / 4)));
    // Stepped window start: skip a multiple of `step` rows from the oldest end, just enough to
    // fit under the cap. Between jumps the first row is fixed, so consecutive turns share the
    // whole history prefix (Anthropic prompt caching matches exact prefixes — a sliding start
    // invalidated the entire cached history on every message).
    const [counted] = await this.db
      .select({ total: sql<number>`count(*)::int` })
      .from(messages)
      .where(and(...conds));
    const total = counted?.total ?? 0;
    const skip = total > cap ? Math.ceil((total - cap) / step) * step : 0;
    const rows = await this.db
      .select()
      .from(messages)
      .where(and(...conds))
      // `createdAt` (defaultNow) can TIE when rows insert in the same instant (rapid inserts on a
      // fast machine — flaked CI), and ties order arbitrarily. `messageId` is a stable secondary
      // key so the window is deterministic. (For real traffic createdAt rarely ties; on a tie the
      // two are effectively simultaneous, so any stable order is fine.)
      .orderBy(asc(messages.createdAt), asc(messages.messageId))
      .offset(skip)
      .limit(cap);
    return rows.map(toStored);
  }

  /** The threads a run may search: its account's own, or just the group it is in. */
  private within(scope: Scope): SQL {
    return scope.kind === 'group'
      ? eq(messages.threadId, scope.threadId)
      : inArray(messages.threadId, threadsOf(this.db, scope.account.id));
  }

  /** Fetch ONE stored row by its message id — `recall_expand`'s deep-fetch
   *  (context-lifecycle recall v2). */
  async messageById(scope: Scope, messageId: string): Promise<StoredMessage | null> {
    const rows = await this.db
      .select()
      .from(messages)
      .where(and(eq(messages.messageId, messageId), this.within(scope)))
      .limit(1);
    return rows[0] ? toStored(rows[0]) : null;
  }

  /**
   * Keyword recall over the conversations `scope` may see (agent-memory: keyword recall, D5
   * upgrade path). Full-text match via the GIN-indexed tsvector. The recall
   * *interface* is intentionally search-by-query so a `pgvector` semantic
   * implementation can slot in later without agent-loop changes (3.6).
   *
   * Each hit carries a `ts_headline` SNIPPET of the match (context-lifecycle recall v2:
   * index fully, display narrowly) — the projection now includes tool-result extracts, so
   * returning whole rows would paste tool output walls into context.
   */
  async recall(scope: Scope, query: string, limit = 10): Promise<RecallHit[]> {
    if (!query.trim()) return [];
    const rows = await this.db
      .select({
        ...getTableColumns(messages),
        snippet: sql<string>`ts_headline('english', ${messages.text}, plainto_tsquery('english', ${query}), 'StartSel=«, StopSel=», MaxFragments=2, MaxWords=40')`,
      })
      .from(messages)
      .where(and(sql`"text_search" @@ plainto_tsquery('english', ${query})`, this.within(scope)))
      .orderBy(desc(messages.timestamp))
      .limit(limit);
    return rows.map((r) => ({ ...toStored(r), snippet: r.snippet }));
  }
}

/** A recall hit: the stored message plus the headline snippet of the match. */
export interface RecallHit extends StoredMessage {
  snippet: string;
}

/** Rebuild normalized attachments (metadata only) from a stored payload's refs. */
function refToAttachment(payload: unknown): Attachment[] {
  return attachmentRefsOf(payload).map((ref, i) => ({
    id: `${i}`,
    filename: ref.name,
    mimeType: ref.mediaType,
    size: ref.size,
    kind: ref.kind,
  }));
}

function toStored(row: typeof messages.$inferSelect): StoredMessage {
  return {
    messageId: row.messageId,
    threadId: row.threadId,
    role: row.role as 'user' | 'assistant',
    senderId: row.senderId,
    senderName: row.senderName ?? undefined,
    text: row.text,
    payload: row.payload ?? null,
    timestamp: row.timestamp,
    isOwner: row.isOwner,
  };
}
