import { randomUUID } from 'node:crypto';
import { and, asc, desc, eq, gt, isNotNull, lt } from 'drizzle-orm';
import type { SunnyConfig } from '../config/index.js';
import type { Db } from '../db/client.js';
import { appDevices, appMessages, type AppMessageRow } from '../db/schema.js';
import { sanitizePgText } from '../gateway/sanitize.js';
import { runSerial } from '../gateway/serial.js';
import type { ConversationStore } from '../gateway/store.js';
import type {
  ChannelCapabilities,
  ChannelEvent,
  Gateway,
  InboundHandler,
  OutboundMessage,
  SendResult,
} from '../gateway/types.js';
import { logger } from '../logger.js';
import { getLiveBus } from '../observability/live.js';
import { LiveFolder, type AppEvent } from './live.js';
import { attachmentRef, appMediaPath, importOutbound, type AppMedia } from './media.js';
import { sendPush } from './push.js';

const log = logger('gateway:app');

/** The owner's one conversation in the app. Separate history from iMessage, by choice for now. */
export const APP_THREAD = 'app:dm:owner';

export interface AppMessage {
  id: string;
  seq: number;
  role: 'user' | 'assistant';
  text: string;
  media: AppMedia[];
  createdAt: string;
}

const toMessage = (r: AppMessageRow): AppMessage => ({
  id: r.id,
  seq: r.seq,
  role: r.role as AppMessage['role'],
  text: r.text,
  media: r.media as AppMedia[],
  createdAt: r.createdAt.toISOString(),
});

/**
 * The Sunny iOS app's channel. Same seam as every driver: inbound arrives from the authenticated
 * `/mobile/api` routes instead of a webhook, and outbound is logged, streamed to connected phones,
 * and pushed to the rest.
 */
export class AppGateway implements Gateway {
  readonly channel = 'app';
  readonly capabilities: ChannelCapabilities = {
    reactions: false,
    readReceipts: false,
    typing: true,
    groups: false,
    proactiveGroup: false,
    media: true,
  };

  private inbound: InboundHandler | null = null;
  private readonly live: LiveFolder;
  private readonly listeners = new Map<(e: AppEvent) => void, string>();
  private readonly sentAt = new Map<string, number>();
  private readonly sendChain = new Map<string, Promise<unknown>>();

  constructor(
    private readonly deps: {
      config: SunnyConfig;
      store: ConversationStore;
      db: Db;
      push?: typeof sendPush;
    },
  ) {
    this.live = new LiveFolder((e) => this.emit(e), deps.config.speechMode === 'direct');
  }

  onInbound(handler: InboundHandler): void {
    this.inbound = handler;
  }

  async start(): Promise<void> {
    getLiveBus().subscribeThread(APP_THREAD, (ev) => this.live.handle(ev));
    log.info('Sunny app channel ready');
  }

  async handleWebhook(): Promise<Response> {
    return new Response('the app channel has no webhook', { status: 404 });
  }

  // --- from the phone -------------------------------------------------------

  /** Accept a message. Idempotent on `id`, so the app can safely retry. */
  async receive(input: { id: string; text: string; media: AppMedia[] }): Promise<AppMessage> {
    const { config, store, db } = this.deps;
    const [row] = await db
      .insert(appMessages)
      .values({
        id: input.id,
        threadId: APP_THREAD,
        role: 'user',
        text: sanitizePgText(input.text),
        media: input.media,
      })
      .onConflictDoNothing()
      .returning();
    const saved =
      row ?? (await db.select().from(appMessages).where(eq(appMessages.id, input.id)))[0]!;
    const message = toMessage(saved);
    const event: ChannelEvent = {
      channel: this.channel,
      threadId: APP_THREAD,
      messageId: input.id,
      senderId: 'app-owner',
      senderName: config.owner.name,
      text: message.text,
      attachments: [],
      timestamp: saved.createdAt,
      isGroup: false,
      isOwner: true,
      isTrusted: true,
      senderRole: 'owner',
    };
    // Also deduped, and run even on a retry: a crash between the two inserts must not lose it.
    const isNew = await store.appendInbound(
      event,
      message.media.map((m) => attachmentRef(config.runtimeDir, m)),
    );
    if (isNew) {
      this.emit({ type: 'message', message });
      this.live.setTyping(true);
      void this.inbound?.(event).catch((err) =>
        log.error('app inbound handler failed', { err: String(err) }),
      );
    }
    return message;
  }

  /** Messages before `before` (or the newest), oldest first. */
  async history(limit: number, before?: number): Promise<AppMessage[]> {
    const rows = await this.deps.db
      .select()
      .from(appMessages)
      .where(
        and(eq(appMessages.threadId, APP_THREAD), before ? lt(appMessages.seq, before) : undefined),
      )
      .orderBy(desc(appMessages.seq))
      .limit(limit);
    return rows.reverse().map(toMessage);
  }

  /**
   * Follow the conversation: replay everything after `afterSeq`, then the live state, then new
   * events. Listens BEFORE reading, so nothing can fall in the gap.
   */
  async follow(
    deviceId: string,
    afterSeq: number,
    push: (e: AppEvent) => void,
  ): Promise<() => void> {
    let queue: AppEvent[] | null = [];
    const listener = (e: AppEvent) => (queue ? queue.push(e) : push(e));
    this.listeners.set(listener, deviceId);
    try {
      const missed = await this.deps.db
        .select()
        .from(appMessages)
        .where(and(eq(appMessages.threadId, APP_THREAD), gt(appMessages.seq, afterSeq)))
        .orderBy(asc(appMessages.seq))
        .limit(500);
      for (const r of missed) push({ type: 'message', message: toMessage(r) });
      for (const e of queue) if (e.type === 'message') push(e);
      for (const e of this.live.snapshot()) push(e);
      push({ type: 'ready' });
      queue = null;
    } catch (err) {
      this.listeners.delete(listener);
      throw err;
    }
    return () => void this.listeners.delete(listener);
  }

  // --- to the phone ---------------------------------------------------------

  send(
    threadId: string,
    message: OutboundMessage,
    opts?: { persist?: boolean },
  ): Promise<SendResult> {
    return runSerial(this.sendChain, threadId, () => this.doSend(threadId, message, opts));
  }

  private async doSend(
    threadId: string,
    message: OutboundMessage,
    opts?: { persist?: boolean },
  ): Promise<SendResult> {
    const { config, store, db } = this.deps;
    let media: AppMedia | undefined;
    let mediaError: string | undefined;
    if (message.attachment) {
      try {
        media = await importOutbound(config.runtimeDir, message.attachment.pathOrUrl);
      } catch (err) {
        mediaError = err instanceof Error ? err.message : String(err);
        log.warn('outbound media failed', { err: mediaError });
        if (message.attachment.required) return { mediaError };
      }
    }
    const id = randomUUID();
    const [row] = await db
      .insert(appMessages)
      .values({
        id,
        threadId,
        role: 'assistant',
        text: sanitizePgText(message.text),
        media: media ? [media] : [],
      })
      .returning();
    const draftId = this.live.claim(message.text);
    this.live.setTyping(false);
    this.emit({ type: 'message', message: toMessage(row!), ...(draftId ? { draftId } : {}) });
    this.sentAt.set(threadId, Date.now());

    const result = media && {
      path: appMediaPath(config.runtimeDir, media.id)!,
      mediaType: media.mediaType,
      kind: media.kind,
      name: media.name,
    };
    if (opts?.persist ?? true) {
      // Already delivered: a failure here must not make the caller's step retry and send twice.
      await store
        .appendOutbound(threadId, id, message.text, this.channel, result)
        .catch((err) => log.error('app outbound history row lost', { err: String(err) }));
    }
    void this.notify(message.text, media);
    log.info('app message sent', { id, media: media?.kind ?? 'none' });
    return {
      messageId: id,
      ...(result ? { media: result } : {}),
      ...(mediaError ? { mediaError } : {}),
    };
  }

  /** Push to paired phones that aren't looking at the conversation right now. */
  private async notify(text: string, media?: AppMedia): Promise<void> {
    try {
      const watching = new Set(this.listeners.values());
      const devices = await this.deps.db
        .select()
        .from(appDevices)
        .where(and(eq(appDevices.revoked, false), isNotNull(appDevices.pushToken)));
      const tokens = devices.filter((d) => !watching.has(d.id)).map((d) => d.pushToken!);
      if (tokens.length === 0) return;
      const body = text.trim() || (media?.kind === 'video' ? 'Sent a video' : 'Sent a photo');
      const dead = await (this.deps.push ?? sendPush)(tokens, body);
      for (const token of dead)
        await this.deps.db
          .update(appDevices)
          .set({ pushToken: null })
          .where(eq(appDevices.pushToken, token));
    } catch (err) {
      log.warn('push failed (message is still in the app)', { err: String(err) });
    }
  }

  // The live folder derives typing from the run itself, which also knows the current activity.
  async startTyping(): Promise<void> {}
  async stopTyping(): Promise<void> {}

  lastSentAt(threadId: string): number | undefined {
    return this.sentAt.get(threadId);
  }

  private emit(e: AppEvent): void {
    for (const fn of this.listeners.keys()) {
      try {
        fn(e);
      } catch {
        // one broken connection must not affect the others
      }
    }
  }
}

/** The app driver behind the runtime gateway, when it is enabled. */
export function asAppGateway(gateway: unknown): AppGateway | undefined {
  const g = gateway as { driverFor?: (c: string) => unknown } | null;
  const driver = g?.driverFor?.('app');
  return driver instanceof AppGateway ? driver : undefined;
}
