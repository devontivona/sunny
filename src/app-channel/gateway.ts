import { randomUUID } from 'node:crypto';
import type { DataUIPart } from 'ai';
import { and, asc, desc, eq, gt, gte, isNotNull, lt } from 'drizzle-orm';
import { accountsOf, OWNER_ACCOUNT_ID } from '../accounts/directory.js';
import { accountOfThread } from '../accounts/threads.js';
import { ARRIVED, claimWelcome, welcomeId, welcomeWaiting } from '../accounts/welcome.js';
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
import { noRoomFor } from './ownership.js';
import { appPerson, appPersonOf, type AppPerson } from './people.js';
import { sendPush } from './push.js';
import { transcribe } from './transcribe.js';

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
/** A voice memo nobody has listened to yet. */
const unheard = (m: AppMedia) =>
  m.kind === 'audio' && m.transcript === undefined && !m.untranscribed;

/** How a message reads to Sunny. */
function toSunny(message: AppMessage): string {
  const memos = message.media
    .filter((m) => m.kind === 'audio' && m.transcript)
    .map((m) => {
      const s = Math.round(m.duration ?? 0);
      const length = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
      return `[Voice memo, ${length}. Transcribed by software, so expect a few misheard words, above all names]\n${m.transcript}`;
    });
  const about = message.task && `[About the task "${message.task.title}" (${message.task.id})]`;
  return [about, ...memos, message.text].filter(Boolean).join('\n');
}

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
    { deviceId: string; threadId: string; tasks: boolean; close?: () => void }
  >();
  private readonly unsubscribe = new Map<string, () => void>();
  private readonly sentAt = new Map<string, number>();
  private readonly sendChain = new Map<string, Promise<unknown>>();
  /** Per thread: memos being listened to, and what was sent after them. */
  private readonly hearing = new Map<string, Promise<unknown>>();

  constructor(
    private readonly deps: {
      config: SunnyConfig;
      store: ConversationStore;
      db: Db;
      push?: typeof sendPush;
      transcribe?: typeof transcribe;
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
      // Here, so that someone who signs up later is followed from their first message.
      const stop = getLiveBus().subscribeThread(threadId, (ev) => live!.handle(ev));
      this.unsubscribe.set(threadId, stop);
    }
    return live;
  }

  onInbound(handler: InboundHandler): void {
    this.inbound = handler;
  }

  async start(): Promise<void> {
    const people = accountsOf(this.deps.config).all().map(appPersonOf);
    for (const { threadId } of people) this.liveFor(threadId);
    if (people.length === 0) log.warn('no one can sign in to the app');
    for (const person of people) await this.resumeHearing(person);
    log.info('Sunny app channel ready');
  }

  async handleWebhook(): Promise<Response> {
    return new Response('the app channel has no webhook', { status: 404 });
  }

  // --- from the phone -------------------------------------------------------

  /**
   * Their phone is opening the conversation. The first time, Sunny starts talking: they see typing
   * at once. Until the hello is sent, every reconnect makes sure that it is still on its way.
   */
  async arrive(person: AppPerson): Promise<void> {
    if (person.role !== 'member') return;
    await claimWelcome(this.deps.db, person.accountId);
    if (!(await welcomeWaiting(this.deps.db, person.accountId))) return;
    this.liveFor(person.threadId).setTyping(true);
    this.handle(this.inboundEvent(person, welcomeId(person.accountId), ARRIVED, new Date()));
  }

  /** Accept a message. Idempotent on `id`, so the app can safely retry. */
  async receive(
    person: AppPerson,
    input: { id: string; text: string; media: AppMedia[]; task?: MessageTask | null },
  ): Promise<AppMessage> {
    const { threadId } = person;
    const { db } = this.deps;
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
    let message = toMessage(saved);
    const again = message.media.some((m) => m.untranscribed);
    if (again)
      message = await this.setMedia(
        message,
        message.media.map(({ untranscribed: _, ...m }) => m),
      );
    if (!message.media.some(unheard) && !this.hearing.has(threadId)) {
      if (await this.hand(person, message)) this.emit(threadId, { type: 'message', message });
      return message;
    }
    // Sunny hears things in the order they were said, so this waits for any memo before it.
    if (row || again) this.emit(threadId, { type: 'message', message });
    this.hear(person, message.id);
    return message;
  }

  /** Give Sunny a message. Deduped, so it is safe to repeat; false = Sunny already had it. */
  private async hand(person: AppPerson, message: AppMessage): Promise<boolean> {
    const { threadId } = person;
    const event = this.inboundEvent(
      person,
      message.id,
      toSunny(message),
      new Date(message.createdAt),
    );
    // If they write before Sunny has said hello, one reply does both.
    if (person.role === 'member') await claimWelcome(this.deps.db, person.accountId);
    const isNew = await this.deps.store.appendInbound(
      event,
      message.media.map((m) => attachmentRef(this.deps.config.runtimeDir, m)),
    );
    if (!isNew) return false;
    this.liveFor(threadId).asked(message.task);
    this.liveFor(threadId).setTyping(true);
    this.handle(event);
    return true;
  }

  private async setMedia(message: AppMessage, media: AppMedia[]): Promise<AppMessage> {
    await this.deps.db.update(appMessages).set({ media }).where(eq(appMessages.id, message.id));
    return { ...message, media };
  }

  /** In the background, in order: turn a message's memos into text, then give it to Sunny. */
  private hear(person: AppPerson, id: string): void {
    const { threadId } = person;
    const job = runSerial(this.hearing, threadId, async () => {
      const [row] = await this.deps.db.select().from(appMessages).where(eq(appMessages.id, id));
      if (!row) return;
      let message = toMessage(row);
      const waiting = message.media.some(unheard);
      const media: AppMedia[] = [];
      for (const m of message.media) media.push(unheard(m) ? await this.listen(m) : m);
      message = { ...message, media };
      const failed = media.some((m) => m.untranscribed);
      const silent =
        !message.text &&
        media.length > 0 &&
        media.every((m) => m.kind === 'audio' && !m.transcript);
      // Before the transcript is saved: until then, a restart starts this message over.
      if (!failed && !silent) await this.hand(person, message);
      if (!waiting) return;
      await this.setMedia(message, media);
      this.emit(threadId, { type: 'message', message });
      if (failed)
        void this.notify(threadId, 'I couldn’t make out your voice memo. Open it to retry.');
    })
      .catch((err) => log.error('voice memo lost its way', { id, err: String(err) }))
      .finally(() => {
        if (this.hearing.get(threadId) === tail) this.hearing.delete(threadId);
      });
    const tail = this.hearing.get(threadId);
    void job;
  }

  private async listen(m: AppMedia): Promise<AppMedia> {
    const { runtimeDir } = this.deps.config;
    const path = appMediaPath(runtimeDir, m.id);
    try {
      if (!path) throw new Error('the file is gone');
      const text = await (this.deps.transcribe ?? transcribe)(runtimeDir, path);
      return { ...m, transcript: sanitizePgText(text) };
    } catch (err) {
      log.error('transcription failed', { media: m.id, err: String(err) });
      return { ...m, untranscribed: true };
    }
  }

  /** Pick up a memo that a restart cut off, and whatever was sent after it. */
  private async resumeHearing(person: AppPerson): Promise<void> {
    const rows = await this.deps.db
      .select()
      .from(appMessages)
      .where(
        and(
          eq(appMessages.threadId, person.threadId),
          eq(appMessages.role, 'user'),
          gte(appMessages.createdAt, new Date(Date.now() - 86_400_000)),
        ),
      )
      .orderBy(asc(appMessages.seq));
    const first = rows.findIndex((r) => toMessage(r).media.some(unheard));
    if (first < 0) return;
    for (const r of rows.slice(first)) if (!toMessage(r).parts.length) this.hear(person, r.id);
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
      isOwner: person.accountId === OWNER_ACCOUNT_ID,
      senderRole: person.role,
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
    /** `close`: how to end this connection, when the account is deleted. */
    opts: { tasks?: boolean; close?: () => void } = {},
  ): Promise<() => void> {
    let queue: AppEvent[] | null = [];
    const listener = (e: AppEvent) => (queue ? queue.push(e) : push(e));
    this.listeners.set(listener, {
      deviceId,
      threadId,
      tasks: opts.tasks ?? false,
      close: opts.close,
    });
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

  /** These conversations are being erased: hang up on any phone, and keep nothing about them. */
  forget(threadIds: string[]): void {
    for (const threadId of threadIds) {
      for (const [fn, listener] of this.listeners) {
        if (listener.threadId !== threadId) continue;
        this.listeners.delete(fn);
        listener.close?.();
      }
      this.unsubscribe.get(threadId)?.();
      this.unsubscribe.delete(threadId);
      this.live.delete(threadId);
      this.sentAt.delete(threadId);
    }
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
    opts?: { persist?: boolean; id?: string },
  ): Promise<SendResult> {
    return runSerial(this.sendChain, threadId, () => this.doSend(threadId, message, opts));
  }

  private async doSend(
    threadId: string,
    message: OutboundMessage,
    opts?: { persist?: boolean; id?: string },
  ): Promise<SendResult> {
    const { config, store, db } = this.deps;
    let media: AppMedia | undefined;
    let mediaError: string | undefined;
    if (message.attachment) {
      try {
        const account = await accountOfThread(db, config, threadId);
        const full = account && (await noRoomFor(db, config, account));
        if (full) throw new Error(full);
        media = await importOutbound(config.runtimeDir, message.attachment.pathOrUrl);
      } catch (err) {
        mediaError = err instanceof Error ? err.message : String(err);
        log.warn('outbound media failed', { err: mediaError });
        if (message.attachment.required) return { mediaError };
      }
    }
    const id = opts?.id ?? randomUUID();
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
      .onConflictDoNothing()
      .returning();
    if (!row) return { messageId: id }; // already said
    const draftId = this.liveFor(threadId).sent(message.text);
    this.emit(threadId, {
      type: 'message',
      message: toMessage(row),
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
