import type { ConversationStore } from './store.js';
import type { OutboundDeliveryRow } from '../db/schema.js';
import { logger } from '../logger.js';

const log = logger('delivery-tracker');

/**
 * Outbound delivery tracking (delivery-status-tracking, 2026-07-07) — closes the
 * phantom-send blind spot: Sendblue's REST 2xx means "accepted", not "delivered"; the real
 * outcome arrives asynchronously as an outbound status webhook that the chat adapter ignores
 * (and, on `service: null`, crashed on). The gateway intercepts those callbacks at OUR route
 * boundary — no adapter patching — and hands them here.
 *
 * A failure status means one of two things, and they need opposite handling:
 *
 *  - DEFINITE: the text did not go out. Resend the IDENTICAL text soon (redelivery, never
 *    regeneration — the composed text is fine, only the transport failed), with short backoff.
 *  - UNCONFIRMED: Sendblue "timed out waiting for message status", i.e. it does not know. During
 *    a stall it is usually still queued and arrives minutes later, so each quick resend becomes
 *    one more copy (2026-12-31: a 7-minute stall delivered one confirmation four times). Wait
 *    {@link UNCONFIRMED_WAIT_MS} for a late delivery first. If a definite failure for the same
 *    send arrives during the wait, the retry is brought forward.
 *
 * A delivery counts under ANY handle the message was sent with: it cancels the pending retry and,
 * if we had already given up, removes the "never delivered" note from history.
 *
 * When every attempt is used up (or a resend cannot be posted), the persisted turn is marked
 * undelivered, so history stops claiming the person saw it, and the owner is told once. That
 * alert is itself untracked: alerts about failed alerts once looped for a whole day.
 *
 * Dedupe: Sendblue repeats callbacks. `claimOutboundRetry` is a conditional `sent → retrying`
 * UPDATE, so one callback per handle wins, and `takeDueOutboundRetry` lets one timer act on it.
 * Scheduled retries live in the table (`retry_at`); {@link DeliveryTracker.resumePending} picks
 * them up after a restart. A crash during the resend itself leaves the row `retrying` with no
 * `retry_at`: it may have gone out, so it is not repeated.
 */

/** Sendblue statuses that mean the message will never arrive. */
const FAILURE_STATUSES = new Set(['ERROR', 'INTERNAL_ERROR', 'TIMEOUT', 'UNDELIVERED']);
/** Statuses that mean the transport accepted/delivered it (READ implies DELIVERED). */
const SUCCESS_STATUSES = new Set(['SENT', 'DELIVERED', 'READ']);

/** Total sends per logical message: the original + 3 retries. */
export const MAX_SEND_ATTEMPTS = 4;
/** Backoff before the first, second and third resend after a definite failure. */
const RETRY_DELAYS_MS = [5_000, 15_000, 45_000];
/** How long an unconfirmed send gets to turn up before it is resent. Observed stalls: 2-7 min. */
export const UNCONFIRMED_WAIT_MS = 15 * 60_000;
/** After a restart, let callbacks missed while down come in before acting on an overdue retry. */
export const RESUME_GRACE_MS = 30_000;

/** True when Sendblue is saying "don't know", not "didn't send". */
export function isUnconfirmed(status: string, detail?: string): boolean {
  return status === 'TIMEOUT' || /timed out waiting for message status/i.test(detail ?? '');
}

/** The slice of Sendblue's outbound status callback the tracker reads. */
export interface OutboundStatusPayload {
  message_handle: string;
  status: string;
  error_message?: string;
  /** Sendblue's own clock: when the message was created and when this status changed. */
  date_sent?: string;
  date_updated?: string;
}

/** True for the webhook bodies the gateway must intercept (the adapter ignores them). */
export function isOutboundStatusCallback(body: unknown): body is OutboundStatusPayload {
  if (typeof body !== 'object' || body === null) return false;
  const b = body as Record<string, unknown>;
  return (
    b.is_outbound === true && typeof b.message_handle === 'string' && typeof b.status === 'string'
  );
}

export interface DeliveryTrackerDeps {
  store: Pick<
    ConversationStore,
    | 'registerOutboundDelivery'
    | 'outboundDeliveryByHandle'
    | 'markOutboundDelivered'
    | 'claimOutboundRetry'
    | 'expediteOutboundRetry'
    | 'takeDueOutboundRetry'
    | 'pendingOutboundRetries'
    | 'completeOutboundRetry'
    | 'markOutboundFailed'
    | 'markTurnUndelivered'
    | 'clearTurnUndelivered'
    | 'recordOutboundStatusEvent'
  >;
  /** Post `text` to `threadId` again (raw transport send, no persist, no re-tracking);
   *  resolves to the new message_handle, or null when the provider returned none. */
  resend: (threadId: string, text: string) => Promise<string | null>;
  /** Best-effort owner notice on terminal failure. Must not be tracked here. */
  notifyOwner: (text: string) => Promise<void>;
  /** Injectable delay (tests pass an immediate resolver). */
  wait?: (ms: number) => Promise<void>;
}

/** Parse a Sendblue ISO timestamp; null when absent or malformed. */
export function parseSendblueDate(raw: string | undefined): Date | null {
  if (!raw) return null;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d;
}

export class DeliveryTracker {
  constructor(private readonly deps: DeliveryTrackerDeps) {}

  /** Register a just-sent text so its status callback can be correlated. Best-effort. */
  async track(handle: string, threadId: string, text: string): Promise<void> {
    try {
      await this.deps.store.registerOutboundDelivery(handle, threadId, text);
    } catch (err) {
      log.warn('outbound tracking failed (send unaffected)', { threadId, err: String(err) });
    }
  }

  /** Handle one outbound status callback. Never throws (webhook already returned 200). */
  async handleStatus(payload: OutboundStatusPayload): Promise<void> {
    const { message_handle: handle, status } = payload;
    try {
      await this.recordEvent(payload);
      if (SUCCESS_STATUSES.has(status)) {
        await this.handleDelivered(handle, status);
        return;
      }
      if (!FAILURE_STATUSES.has(status)) {
        log.debug('unrecognized outbound status ignored', { handle, status });
        return;
      }
      await this.handleFailure(handle, status, payload.error_message);
    } catch (err) {
      log.error('outbound status handling failed', { handle, status, err: String(err) });
    }
  }

  /** Measurement only: keep every status with Sendblue's timestamps. Never throws, so a
   *  failed write can't stop the status from being handled. */
  private async recordEvent(payload: OutboundStatusPayload): Promise<void> {
    try {
      await this.deps.store.recordOutboundStatusEvent(
        payload.message_handle,
        payload.status,
        parseSendblueDate(payload.date_sent),
        parseSendblueDate(payload.date_updated),
      );
    } catch (err) {
      log.warn('outbound status event not recorded', {
        handle: payload.message_handle,
        status: payload.status,
        err: String(err),
      });
    }
  }

  /** Pick up retries that were scheduled before a restart. Never throws. */
  async resumePending(): Promise<void> {
    try {
      const rows = await this.deps.store.pendingOutboundRetries();
      if (rows.length) log.info('resuming scheduled resends', { count: rows.length });
      for (const row of rows) void this.runRetry(row, RESUME_GRACE_MS);
    } catch (err) {
      log.error('could not resume scheduled resends', { err: String(err) });
    }
  }

  private async handleDelivered(handle: string, status: string): Promise<void> {
    const before = await this.deps.store.markOutboundDelivered(handle, status);
    if (!before || before.status === 'delivered' || before.status === 'sent') return;
    log.info('late delivery; no resend needed', {
      threadId: before.threadId,
      handle,
      was: before.status,
      attempts: before.attempts,
    });
    if (before.status === 'failed') {
      await this.deps.store.clearTurnUndelivered(before.threadId, before.text);
    }
  }

  private async handleFailure(handle: string, status: string, detail?: string): Promise<void> {
    const row = await this.deps.store.outboundDeliveryByHandle(handle);
    const unconfirmed = isUnconfirmed(status, detail);
    // A definite failure on the last attempt has nothing left to wait for.
    const delayMs = unconfirmed
      ? UNCONFIRMED_WAIT_MS
      : !row || row.attempts >= MAX_SEND_ATTEMPTS
        ? 0
        : (RETRY_DELAYS_MS[row.attempts - 1] ?? 0);
    const retryAt = new Date(Date.now() + delayMs);
    const claimed =
      (await this.deps.store.claimOutboundRetry(handle, status, retryAt)) ??
      (unconfirmed ? null : await this.deps.store.expediteOutboundRetry(handle, status, retryAt));
    if (!claimed) {
      // Unknown or superseded handle, a duplicate callback, or already settled.
      log.debug('failure callback not actionable', {
        handle,
        status,
        detail,
        rowStatus: row?.status,
      });
      return;
    }
    log.warn(
      unconfirmed
        ? 'outbound delivery unconfirmed; waiting for it to turn up'
        : 'outbound delivery failed; retrying',
      { threadId: claimed.threadId, handle, status, detail, attempts: claimed.attempts, delayMs },
    );
    await this.runRetry(claimed);
  }

  /** Wait until a scheduled retry is due, then resend, or give up if attempts are used up. */
  private async runRetry(scheduled: OutboundDeliveryRow, minDelayMs = 0): Promise<void> {
    const { id, retryAt } = scheduled;
    if (!retryAt) return;
    try {
      const delay = Math.max(minDelayMs, retryAt.getTime() - Date.now());
      await (this.deps.wait ?? defaultWait)(delay);

      const row = await this.deps.store.takeDueOutboundRetry(id, retryAt);
      if (!row) return; // it arrived, or another callback brought the retry forward
      if (row.attempts >= MAX_SEND_ATTEMPTS) {
        await this.finalizeFailure(row);
        return;
      }
      let newHandle: string | null;
      try {
        newHandle = await this.deps.resend(row.threadId, row.text);
        if (!newHandle) throw new Error('resend returned no message_handle');
      } catch (err) {
        // The transport itself is refusing us — don't grind through more attempts blind.
        log.error('resend failed; marking undelivered', { id, err: String(err) });
        await this.finalizeFailure(row);
        return;
      }
      await this.deps.store.completeOutboundRetry(id, newHandle);
    } catch (err) {
      log.error('scheduled resend failed', { id, err: String(err) });
    }
  }

  /** Out of options: record the terminal failure, fix history, tell the owner. */
  private async finalizeFailure({
    id,
    messageHandle: handle,
    threadId,
    text,
    attempts,
    lastStatus,
  }: OutboundDeliveryRow): Promise<void> {
    const status = lastStatus ?? 'unknown';
    const row = await this.deps.store.markOutboundFailed(id, status);
    if (!row) return; // it arrived, or was already finalized
    log.error('outbound delivery failed terminally', { threadId, handle, status, attempts });

    // History honesty (the phantom-send fix): the persisted turn must stop claiming this
    // text was delivered, or the next turn "waits" on a reply to a message nobody received.
    const note =
      'DELIVERY FAILURE: this message was never delivered — the recipient has NOT seen it';
    const marked = await this.deps.store.markTurnUndelivered(threadId, text, note).catch((err) => {
      log.error('markTurnUndelivered failed', { threadId, err: String(err) });
      return false;
    });
    if (!marked) {
      log.warn('no persisted turn matched the failed text (history not marked)', { threadId });
    }
    // It may have arrived while we were writing that note.
    const now = await this.deps.store.outboundDeliveryByHandle(handle);
    if (now?.status === 'delivered') {
      await this.deps.store.clearTurnUndelivered(threadId, text);
      return;
    }

    const preview = text.length > 120 ? `${text.slice(0, 120)}…` : text;
    await this.deps
      .notifyOwner(
        `Heads up: an iMessage failed to deliver after ${attempts} attempts ` +
          `(thread ${threadId}, Sendblue status ${status}). The recipient never got: "${preview}"`,
      )
      .catch((err) => log.warn('owner notice failed', { err: String(err) }));
  }
}

function defaultWait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
