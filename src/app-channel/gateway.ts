import { randomUUID } from 'node:crypto';
import type { DataUIPart } from 'ai';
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
import { appPerson, type AppPerson } from './people.js';
import { sendPush } from './push.js';

const log = logger('gateway:app');

export interface AppMessage {
  id: string;
  seq: number;
  role: 'user' | 'assistant';
  text: string;
  media: AppMedia[];
  /** The task this message is about, as it was named when sent. */
  task: MessageTask | null;
  parts: AppPart[];
  createdAt: string;
}
/** Native UI inside the conversation, in the AI SDK's data part format. Apps skip unknown types. */
export type AppPart = DataUIPart<{
  /** Something they did to `task` in the Tasks tab. */
  'task-action': { action: 'create' | 'start' | 'reopen' | 'done' | 'dismiss'; note?: string };
}>;
export interface MessageTask {
  id: string;
  title: string;
}

const toMessage = (r: AppMessageRow): AppMessage => ({
  id: r.id,
  seq: r.seq,
  role: r.role as AppMessage['role'],
  text: r.text,
  media: r.media as AppMedia[],
  task: r.task as MessageTask | null,
  parts: r.parts as AppPart[],
  createdAt: r.createdAt.toISOString(),
});

/**
 * The Sunny iOS app's channel: one conversation per person, separate from their iMessage thread by
 * choice for now. Same seam as every driver: inbound arrives from the authenticated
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
  private readonly live = new Map<string, LiveFolder>();
  private readonly listeners = new Map<
    (e: AppEvent) => void,
    { deviceId: string; threadId: string; tasks: boolean }
  >();
  private readonly sentAt = new Map<string, number>();
  private readonly sendChain = new Map<string, Promise<unknown>>();

  constructor(
    private readonly deps: {
      config: SunnyConfig;
      store: ConversationStore;
      db: Db;
      push?: typeof sendPush;
    },
  ) {}

  private liveFor(threadId: string): LiveFolder {
    let live = this.live.get(threadId);
    if (!live) {
      live = new LiveFolder(
        (e) => this.emit(threadId, e),
        this.deps.config.speechMode === 'direct',
      );
      this.live.set(threadId, live);
    }
    return live;
  }

  onInbound(handler: InboundHandler): void {
    this.inbound = handler;
  }

  async start(): Promise<void> {
    const { owner, family } = this.deps.config;
    const people = [null, ...family.flatMap((p) => p.identities.slice(0, 1))]
      .map((identity) => appPerson(this.deps.config, identity))
      .filter((p) => p !== null);
    for (const { threadId } of people)
      getLiveBus().subscribeThread(threadId, (ev) => this.liveFor(threadId).handle(ev));
    if (people.length === 0) log.warn('no one can sign in to the app', { owner: owner.name });
    log.info('Sunny app channel ready');
  }

  async handleWebhook(): Promise<Response> {
    return new Response('the app channel has no webhook', { status: 404 });
  }

  // --- from the phone -------------------------------------------------------

  /** Accept a message. Idempotent on `id`, so the app can safely retry. */
  async receive(
    person: AppPerson,
    input: { id: string; text: string; media: AppMedia[]; task?: MessageTask | null },
  ): Promise<AppMessage> {
    const { threadId } = person;
    const { config, store, db } = this.deps;
    const [row] = await db
      .insert(appMessages)
      .values({
        id: input.id,
        threadId,
        role: 'user',
        text: sanitizePgText(input.text),
        media: input.media,
        task: input.task ?? null,
      })
      .onConflictDoNothing()
      .returning();
    const saved =
      row ??
      (
        await db
          .select()
          .from(appMessages)
          .where(and(eq(appMessages.id, input.id), eq(appMessages.threadId, threadId)))
      )[0];
    if (!saved) throw new Error('message id belongs to another conversation');
    const message = toMessage(saved);
    const text = message.task
      ? `[About the task "${message.task.title}" (${message.task.id})]\n${message.text}`
      : message.text;
    const event = this.inboundEvent(person, input.id, text, saved.createdAt);
    // Also deduped, and run even on a retry: a crash between the two inserts must not lose it.
    const isNew = await store.appendInbound(
      event,
      message.media.map((m) => attachmentRef(config.runtimeDir, m)),
    );
    if (isNew) {
      this.emit(threadId, { type: 'message', message });
      this.liveFor(threadId).asked(message.task);
      this.liveFor(threadId).setTyping(true);
      this.handle(event);
    }
    return message;
  }

  /**
   * Something they did to a task in the app. The conversation shows it as `part`, and Sunny gets
   * `text` with their authority, like a message (null: nothing for Sunny to do). Idempotent on `id`.
   */
  async tap(
    person: AppPerson,
    id: string,
    tap: { task: MessageTask; part: AppPart; text: string | null },
  ): Promise<void> {
    const { threadId } = person;
    const [row] = await this.deps.db
      .insert(appMessages)
      .values({ id, threadId, role: 'user', text: '', task: tap.task, parts: [tap.part] })
      .onConflictDoNothing()
      .returning();
    if (row) this.emit(threadId, { type: 'message', message: toMessage(row) });
    if (tap.text === null) return;
    const event = this.inboundEvent(person, id, tap.text, new Date());
    if (!(await this.deps.store.appendInbound(event))) return;
    this.liveFor(threadId).asked(tap.task);
    this.handle(event);
  }

  private inboundEvent(
    person: AppPerson,
    messageId: string,
    text: string,
    timestamp: Date,
  ): ChannelEvent {
    return {
      channel: this.channel,
      threadId: person.threadId,
      messageId,
      senderId: person.senderId,
      senderName: person.name,
      text,
      attachments: [],
      timestamp,
      isGroup: false,
      isOwner: person.isOwner,
      isTrusted: true,
      senderRole: person.isOwner ? 'owner' : 'family',
    };
  }

  private handle(event: ChannelEvent): void {
    void this.inbound?.(event).catch((err) =>
      log.error('app inbound handler failed', { err: String(err) }),
    );
  }

  /** Messages before `before` (or the newest), oldest first. */
  async history(threadId: string, limit: number, before?: number): Promise<AppMessage[]> {
    const rows = await this.deps.db
      .select()
      .from(appMessages)
      .where(
        and(eq(appMessages.threadId, threadId), before ? lt(appMessages.seq, before) : undefined),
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
    threadId: string,
    deviceId: string,
    afterSeq: number,
    push: (e: AppEvent) => void,
    opts: { tasks?: boolean } = {},
  ): Promise<() => void> {
    let queue: AppEvent[] | null = [];
    const listener = (e: AppEvent) => (queue ? queue.push(e) : push(e));
    this.listeners.set(listener, { deviceId, threadId, tasks: opts.tasks ?? false });
    try {
      const missed = await this.deps.db
        .select()
        .from(appMessages)
        .where(and(eq(appMessages.threadId, threadId), gt(appMessages.seq, afterSeq)))
        .orderBy(asc(appMessages.seq))
        .limit(500);
      for (const r of missed) push({ type: 'message', message: toMessage(r) });
      for (const e of queue) if (e.type === 'message' || e.type === 'tasks') push(e);
      for (const e of this.liveFor(threadId).snapshot()) push(e);
      push({ type: 'ready' });
      queue = null;
    } catch (err) {
      this.listeners.delete(listener);
      throw err;
    }
    return () => void this.listeners.delete(listener);
  }

  /**
   * Tell this person's connected phones to fetch their task list again. `task`: the one Sunny
   * changed during this conversation's turn, which the turn's messages are then about.
   */
  tasksChanged(threadId: string, task?: MessageTask): void {
    if (task) this.liveFor(threadId).touched(task);
    this.emit(threadId, { type: 'tasks' });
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
        task: this.liveFor(threadId).about(),
      })
      .returning();
    const draftId = this.liveFor(threadId).sent(message.text);
    this.emit(threadId, {
      type: 'message',
      message: toMessage(row!),
      ...(draftId ? { draftId } : {}),
    });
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
    void this.notify(threadId, message.text, media);
    log.info('app message sent', { id, media: media?.kind ?? 'none' });
    return {
      messageId: id,
      ...(result ? { media: result } : {}),
      ...(mediaError ? { mediaError } : {}),
    };
  }

  /** Push to this person's phones that aren't looking at the conversation right now. */
  private async notify(threadId: string, text: string, media?: AppMedia): Promise<void> {
    try {
      const watching = new Set([...this.listeners.values()].map((l) => l.deviceId));
      const devices = await this.deps.db
        .select()
        .from(appDevices)
        .where(and(eq(appDevices.revoked, false), isNotNull(appDevices.pushToken)));
      const tokens = devices
        .filter((d) => appPerson(this.deps.config, d.identity)?.threadId === threadId)
        .filter((d) => !watching.has(d.id))
        .map((d) => d.pushToken!);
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

  private emit(threadId: string, e: AppEvent): void {
    for (const [fn, listener] of this.listeners) {
      if (listener.threadId !== threadId || (e.type === 'tasks' && !listener.tasks)) continue;
      try {
        fn(e);
      } catch {
        // one broken connection must not affect the others
      }
    }
  }
}

/**
 * The app driver behind the runtime gateway, when it is enabled. Found by channel, not
 * `instanceof`: workflow steps are bundled with their own copy of the class.
 */
export function asAppGateway(gateway: unknown): AppGateway | undefined {
  const g = gateway as { driverFor?: (c: string) => unknown } | null;
  return g?.driverFor?.('app') as AppGateway | undefined;
}
