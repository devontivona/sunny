import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConversationStore } from '../src/gateway/store.js';
import {
  DeliveryTracker,
  MAX_SEND_ATTEMPTS,
  RESUME_GRACE_MS,
  UNCONFIRMED_WAIT_MS,
} from '../src/gateway/deliveryTracker.js';
import { toModelMessages } from '../src/agent/turn.js';
import { createTestDb, type TestDb } from './db.js';

/**
 * Outbound delivery tracking against a real (PGlite) database (delivery-status-tracking,
 * 2026-07-07): the register → claim → complete/fail row lifecycle, the conditional-UPDATE
 * dedupe that lets exactly one status callback win a retry, and the history-honesty repair
 * (`markTurnUndelivered`) whose `data-delivery-failure` part must render into model history
 * as a bracketed note — the phantom-send fix.
 */
describe('outbound delivery tracking (store)', () => {
  let tdb: TestDb;
  let store: ConversationStore;
  const THREAD = 'sendblue:owner:kate';

  beforeEach(async () => {
    tdb = await createTestDb();
    store = new ConversationStore(tdb.db, 30);
  });
  afterEach(async () => {
    await tdb.teardown();
  });

  it('one callback claims a retry, and one timer takes it', async () => {
    await store.registerOutboundDelivery('h1', THREAD, 'hello kate');
    const at = new Date();
    const claimed = await store.claimOutboundRetry('h1', 'ERROR', at);
    expect(claimed).toMatchObject({ status: 'retrying', attempts: 1, threadId: THREAD });
    expect(await store.claimOutboundRetry('h1', 'ERROR', at)).toBeNull();

    expect(await store.takeDueOutboundRetry(claimed!.id, new Date(at.getTime() + 1))).toBeNull();
    expect(await store.takeDueOutboundRetry(claimed!.id, at)).toMatchObject({ retryAt: null });
    expect(await store.takeDueOutboundRetry(claimed!.id, at)).toBeNull();
  });

  it('a resend re-keys the row but remembers the old handle', async () => {
    await store.registerOutboundDelivery('h1', THREAD, 'hello kate');
    const claimed = await store.claimOutboundRetry('h1', 'ERROR', new Date());
    await store.completeOutboundRetry(claimed!.id, 'h2');
    expect(await store.outboundDeliveryByHandle('h1')).toBeNull();
    expect(await store.outboundDeliveryByHandle('h2')).toMatchObject({
      status: 'sent',
      attempts: 2,
      earlierHandles: ['h1'],
    });
    await store.markOutboundDelivered('h1', 'DELIVERED');
    expect(await store.outboundDeliveryByHandle('h2')).toMatchObject({ status: 'delivered' });
  });

  it('a delivery during the resend is not undone when the resend completes', async () => {
    await store.registerOutboundDelivery('h1', THREAD, 'hello kate');
    const claimed = await store.claimOutboundRetry('h1', 'ERROR', new Date());
    await store.markOutboundDelivered('h1', 'DELIVERED');
    await store.completeOutboundRetry(claimed!.id, 'h2');
    expect(await store.outboundDeliveryByHandle('h2')).toMatchObject({ status: 'delivered' });
    expect(await store.markOutboundFailed(claimed!.id, 'ERROR')).toBeNull();
  });

  it('markOutboundDelivered records success', async () => {
    await store.registerOutboundDelivery('h1', THREAD, 'hello kate');
    await store.markOutboundDelivered('h1', 'DELIVERED');
    expect(await store.outboundDeliveryByHandle('h1')).toMatchObject({
      status: 'delivered',
      lastStatus: 'DELIVERED',
    });
  });

  it('markTurnUndelivered patches the matching turn row and the note renders into history', async () => {
    // A persisted conversational turn whose final text was the failed send (the Kate case).
    const finalText = 'Quick questions: 1. bracket? 2. mega backdoor? 3. savings target?';
    await store.appendTurn(
      THREAD,
      {
        role: 'assistant',
        parts: [{ type: 'text', text: finalText }],
        metadata: { delivered: 'text' },
      },
      finalText,
    );

    const marked = await store.markTurnUndelivered(
      THREAD,
      finalText,
      'DELIVERY FAILURE: this message was never delivered — the recipient has NOT seen it',
    );
    expect(marked).toBe(true);

    const window = await store.recentWindow(THREAD);
    const row = window.find((m) => m.role === 'assistant')!;
    const payload = row.payload as { metadata: { delivered: string }; parts: { type: string }[] };
    expect(payload.metadata.delivered).toBe('failed');
    expect(payload.parts.some((p) => p.type === 'data-delivery-failure')).toBe(true);

    // Read-time rendering: the model sees the failure as a bracketed fact after the text.
    const model = await toModelMessages(window, false);
    const assistant = model.find((m) => m.role === 'assistant')!;
    const rendered = JSON.stringify(assistant.content);
    expect(rendered).toContain('DELIVERY FAILURE');
    expect(rendered).toContain('never delivered');
  });

  it('markTurnUndelivered returns false when nothing matches (caller logs, no crash)', async () => {
    expect(await store.markTurnUndelivered(THREAD, 'text that was never persisted', 'note')).toBe(
      false,
    );
  });
});

/** The tracker over a real store, with waits released by hand. */
describe('delivery tracker during a Sendblue stall', () => {
  let tdb: TestDb;
  let store: ConversationStore;
  let waits: { ms: number; release: () => void }[];
  let resent: string[];
  let alerts: string[];
  let running: Promise<void>[];
  const THREAD = 'sendblue:owner:kate';
  const TEXT = 'Your table is booked for 6pm.';
  const UNSURE = 'Timed out waiting for message status, please try again';
  const NOT_SENT = 'Message preparation expired before sending; nothing was sent.';

  const makeTracker = () =>
    new DeliveryTracker({
      store,
      resend: async () => {
        resent.push(`h${resent.length + 2}`);
        return resent.at(-1)!;
      },
      notifyOwner: async (text) => void alerts.push(text),
      wait: (ms) => new Promise((release) => waits.push({ ms, release })),
    });
  let tracker: DeliveryTracker;
  const status = (message_handle: string, value: string, error_message?: string) => {
    const done = tracker.handleStatus({ message_handle, status: value, error_message });
    running.push(done);
    return done;
  };
  const waitCount = (n: number) => expect.poll(() => waits.length).toBe(n);
  const releaseAll = async () => {
    for (const w of waits) w.release();
    await Promise.all(running);
  };
  const lastTurn = async () =>
    (await store.recentWindow(THREAD)).filter((m) => m.role === 'assistant').at(-1)!;

  beforeEach(async () => {
    tdb = await createTestDb();
    store = new ConversationStore(tdb.db, 30);
    waits = [];
    resent = [];
    alerts = [];
    running = [];
    tracker = makeTracker();
    await store.appendTurn(
      THREAD,
      {
        role: 'assistant',
        parts: [{ type: 'text', text: TEXT }],
        metadata: { delivered: 'text' },
      },
      TEXT,
    );
    await tracker.track('h1', THREAD, TEXT);
  });
  afterEach(async () => {
    await tdb.teardown();
  });

  it('sends nothing twice when the text turns up during the wait', async () => {
    void status('h1', 'ERROR', UNSURE);
    await waitCount(1);
    expect(waits[0]!.ms).toBeGreaterThan(UNCONFIRMED_WAIT_MS - 5_000);
    await status('h1', 'ERROR', UNSURE); // Sendblue repeats itself
    await status('h1', 'DELIVERED');
    await releaseAll();
    expect(resent).toEqual([]);
    expect(alerts).toEqual([]);
  });

  it('resends once when an unconfirmed text never turns up', async () => {
    void status('h1', 'ERROR', UNSURE);
    await waitCount(1);
    await releaseAll();
    expect(resent).toEqual(['h2']);
  });

  it('brings the resend forward once Sendblue says nothing was sent', async () => {
    void status('h1', 'ERROR', UNSURE);
    await waitCount(1);
    void status('h1', 'ERROR', NOT_SENT);
    await waitCount(2);
    expect(waits[1]!.ms).toBeLessThanOrEqual(5_000);
    await releaseAll();
    expect(resent).toEqual(['h2']); // the superseded 15-minute timer does nothing
  });

  it('alerts once when every attempt fails, and takes it back on a late delivery', async () => {
    for (const handle of ['h1', 'h2', 'h3', 'h4']) {
      void status(handle, 'ERROR', NOT_SENT);
      await waitCount(Number(handle.slice(1)));
      await releaseAll();
    }
    expect(resent).toHaveLength(MAX_SEND_ATTEMPTS - 1);
    expect(alerts).toHaveLength(1);
    expect((await lastTurn()).text).toContain('DELIVERY FAILURE');

    await status('h2', 'DELIVERED'); // an earlier attempt, not the newest
    const turn = await lastTurn();
    expect(turn.text).toBe(TEXT);
    expect(turn.payload).toMatchObject({ metadata: { delivered: 'text' } });
    expect(JSON.stringify(turn.payload)).not.toContain('data-delivery-failure');
  });

  it('a restart keeps the scheduled resend', async () => {
    void status('h1', 'ERROR', UNSURE);
    await waitCount(1); // this timer dies with the old process
    tracker = makeTracker();
    await tracker.resumePending();
    await waitCount(2);
    expect(waits[1]!.ms).toBeGreaterThanOrEqual(RESUME_GRACE_MS);
    waits[1]!.release();
    await expect.poll(() => resent).toEqual(['h2']);
    await expect
      .poll(async () => (await store.outboundDeliveryByHandle('h2'))?.status)
      .toBe('sent');
  });
});
