import { describe, expect, it, vi } from 'vitest';
import {
  DeliveryTracker,
  isOutboundStatusCallback,
  isUnconfirmed,
  MAX_SEND_ATTEMPTS,
  type DeliveryTrackerDeps,
} from './deliveryTracker.js';
import type { OutboundDeliveryRow } from '../db/schema.js';

/** A minimal in-memory double of the store's outbound-delivery surface. */
function makeDeps(overrides: Partial<Record<string, unknown>> = {}) {
  const row = (extra: Partial<OutboundDeliveryRow> = {}): OutboundDeliveryRow => ({
    id: 'row-1',
    messageHandle: 'h1',
    threadId: 'sendblue:owner:kate',
    text: 'the three questions',
    status: 'sent',
    attempts: 2,
    lastStatus: null,
    earlierHandles: [],
    retryAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...extra,
  });
  const store = {
    registerOutboundDelivery: vi.fn(async () => {}),
    outboundDeliveryByHandle: vi.fn(async () => null as OutboundDeliveryRow | null),
    markOutboundDelivered: vi.fn(async () => null as OutboundDeliveryRow | null),
    claimOutboundRetry: vi.fn(async () => null as OutboundDeliveryRow | null),
    expediteOutboundRetry: vi.fn(async () => null as OutboundDeliveryRow | null),
    takeDueOutboundRetry: vi.fn(async () => null as OutboundDeliveryRow | null),
    pendingOutboundRetries: vi.fn(async () => [] as OutboundDeliveryRow[]),
    clearTurnUndelivered: vi.fn(async () => true),
    completeOutboundRetry: vi.fn(async () => {}),
    markOutboundFailed: vi.fn(async () => row({ status: 'failed' }) as OutboundDeliveryRow | null),
    markTurnUndelivered: vi.fn(async () => true),
    recordOutboundStatusEvent: vi.fn(async () => {}),
    ...overrides,
  };
  const resend = vi.fn(async () => 'h2');
  const notifyOwner = vi.fn(async () => {});
  const deps = {
    store,
    resend,
    notifyOwner,
    wait: async () => {}, // no real backoff in tests
  } as unknown as DeliveryTrackerDeps;
  return { store, resend, notifyOwner, deps, row };
}

describe('isOutboundStatusCallback', () => {
  it('matches outbound status callbacks and nothing else', () => {
    expect(
      isOutboundStatusCallback({ is_outbound: true, message_handle: 'h', status: 'ERROR' }),
    ).toBe(true);
    // Inbound message webhook — must forward to the adapter untouched.
    expect(
      isOutboundStatusCallback({ is_outbound: false, message_handle: 'h', status: 'RECEIVED' }),
    ).toBe(false);
    // Typing webhook / junk.
    expect(isOutboundStatusCallback({ is_typing: true })).toBe(false);
    expect(isOutboundStatusCallback(null)).toBe(false);
    expect(isOutboundStatusCallback('ERROR')).toBe(false);
  });
});

describe('DeliveryTracker status events', () => {
  it('records every status with Sendblue timestamps, before handling', async () => {
    const { store, deps } = makeDeps();
    await new DeliveryTracker(deps).handleStatus({
      message_handle: 'h1',
      status: 'DELIVERED',
      date_sent: '2026-12-29T10:00:00.000Z',
      date_updated: '2026-12-29T10:00:54.000Z',
    });
    expect(store.recordOutboundStatusEvent).toHaveBeenCalledWith(
      'h1',
      'DELIVERED',
      new Date('2026-12-29T10:00:00.000Z'),
      new Date('2026-12-29T10:00:54.000Z'),
    );
  });

  it('records null for missing or malformed timestamps and still handles the status', async () => {
    const { store, deps } = makeDeps();
    await new DeliveryTracker(deps).handleStatus({
      message_handle: 'h1',
      status: 'DELIVERED',
      date_updated: 'garbage',
    });
    expect(store.recordOutboundStatusEvent).toHaveBeenCalledWith('h1', 'DELIVERED', null, null);
    expect(store.markOutboundDelivered).toHaveBeenCalledWith('h1', 'DELIVERED');
  });

  it('a failing event write never blocks status handling', async () => {
    const { store, deps } = makeDeps();
    store.recordOutboundStatusEvent.mockRejectedValueOnce(new Error('db down'));
    await new DeliveryTracker(deps).handleStatus({ message_handle: 'h1', status: 'DELIVERED' });
    expect(store.markOutboundDelivered).toHaveBeenCalledWith('h1', 'DELIVERED');
  });
});

describe('DeliveryTracker', () => {
  it('records success statuses without retrying', async () => {
    const { store, resend, deps } = makeDeps();
    await new DeliveryTracker(deps).handleStatus({ message_handle: 'h1', status: 'DELIVERED' });
    expect(store.markOutboundDelivered).toHaveBeenCalledWith('h1', 'DELIVERED');
    expect(store.claimOutboundRetry).not.toHaveBeenCalled();
    expect(resend).not.toHaveBeenCalled();
  });

  it('an unclaimed duplicate callback does nothing (dedupe)', async () => {
    const { store, resend, deps, row } = makeDeps();
    store.outboundDeliveryByHandle.mockResolvedValueOnce(row({ status: 'retrying' }));
    await new DeliveryTracker(deps).handleStatus({ message_handle: 'h1', status: 'ERROR' });
    expect(resend).not.toHaveBeenCalled();
    expect(store.markOutboundFailed).not.toHaveBeenCalled();
  });

  it('a resend that cannot be posted finalizes immediately (transport is down)', async () => {
    const { store, resend, notifyOwner, deps, row } = makeDeps();
    const claimed = row({ status: 'retrying', attempts: 1, retryAt: new Date() });
    store.claimOutboundRetry.mockResolvedValueOnce(claimed);
    store.takeDueOutboundRetry.mockResolvedValueOnce(claimed);
    resend.mockRejectedValueOnce(new Error('sendblue 500'));
    await new DeliveryTracker(deps).handleStatus({ message_handle: 'h1', status: 'ERROR' });
    expect(store.markOutboundFailed).toHaveBeenCalled();
    expect(store.markTurnUndelivered).toHaveBeenCalled();
    expect(notifyOwner).toHaveBeenCalledTimes(1);
  });

  it('stays quiet when the text arrived before it could be marked failed', async () => {
    const { store, notifyOwner, deps, row } = makeDeps();
    const claimed = row({
      status: 'retrying',
      attempts: MAX_SEND_ATTEMPTS,
      retryAt: new Date(),
    });
    store.claimOutboundRetry.mockResolvedValueOnce(claimed);
    store.takeDueOutboundRetry.mockResolvedValueOnce(claimed);
    store.markOutboundFailed.mockResolvedValueOnce(null);
    await new DeliveryTracker(deps).handleStatus({ message_handle: 'h1', status: 'ERROR' });
    expect(store.markTurnUndelivered).not.toHaveBeenCalled();
    expect(notifyOwner).not.toHaveBeenCalled();
  });

  it('unknown handles are ignored (untracked sends, e.g. media)', async () => {
    const { store, resend, deps } = makeDeps();
    await new DeliveryTracker(deps).handleStatus({ message_handle: 'nope', status: 'ERROR' });
    expect(resend).not.toHaveBeenCalled();
    expect(store.markOutboundFailed).not.toHaveBeenCalled();
  });

  it('never throws out of handleStatus (webhook already answered 200)', async () => {
    const { store, deps } = makeDeps();
    store.markOutboundDelivered.mockRejectedValueOnce(new Error('db down'));
    await expect(
      new DeliveryTracker(deps).handleStatus({ message_handle: 'h1', status: 'DELIVERED' }),
    ).resolves.toBeUndefined();
  });
});

describe('isUnconfirmed', () => {
  it('separates "do not know" from "did not send"', () => {
    const timedOut = 'Timed out waiting for message status, please try again';
    expect(isUnconfirmed('ERROR', timedOut)).toBe(true);
    expect(isUnconfirmed('TIMEOUT')).toBe(true);
    expect(
      isUnconfirmed('ERROR', 'Message preparation expired before sending; nothing was sent.'),
    ).toBe(false);
    expect(isUnconfirmed('INTERNAL_ERROR')).toBe(false);
  });
});
