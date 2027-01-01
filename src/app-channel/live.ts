import type { UIMessageChunk } from 'ai';
import { NO_REPLY_SENTINEL } from '../agent/delivery.js';
import { finalizeSpeech } from '../agent/voice.js';
import type { LiveEvent } from '../observability/live.js';
import type { AppMessage, MessageTask } from './gateway.js';

/** Server → app events, sent as SSE `data:` JSON. */
export type AppEvent =
  /** A finished message. `draftId` = the streamed draft it replaces, if any. */
  | { type: 'message'; message: AppMessage; draftId?: string }
  /** The full text so far of a message being written. */
  | { type: 'draft'; id: string; text: string }
  /** A draft that was never sent (e.g. Sunny chose silence). */
  | { type: 'discard'; id: string }
  | { type: 'typing'; on: boolean; activity?: string }
  /** The task list changed; fetch it again. Only for apps that asked: older ones crash on it. */
  | { type: 'tasks' }
  /** Everything missed has been sent; drafts not re-sent after this are stale. */
  | { type: 'ready' };

const ACTIVITY: [RegExp, string][] = [
  [/^(recall|read_topic|memory|set_name)/, 'Checking memory'],
  [/^task_/, 'Updating tasks'],
  [/^delegate/, 'Handing off to a helper'],
  [/^schedule|^cancel_run|^list_runs/, 'Checking schedules'],
  [/^(send|view)_(image|video)/, 'Working on media'],
  [/^file_/, 'Working with files'],
  [/^(message|wait)$/, 'Working'],
];

/** A short, plain description of a tool call. Never includes the tool's input. */
export function activityFor(tool: string): string {
  const known = ACTIVITY.find(([re]) => re.test(tool));
  if (known) return known[1];
  const server = tool.includes('__') ? tool.split('__')[0]! : null;
  return server ? `Using ${server.replace(/[-_]+/g, ' ')}` : 'Working on it';
}

/** What may be shown of a draft: nothing once it is silent, and never part of the silence token. */
export function visibleDraft(raw: string): string {
  if (raw.includes(NO_REPLY_SENTINEL)) return '';
  for (let n = Math.min(NO_REPLY_SENTINEL.length - 1, raw.length); n > 0; n--) {
    if (NO_REPLY_SENTINEL.startsWith(raw.slice(-n))) return raw.slice(0, -n).trim();
  }
  return raw.trim();
}

/**
 * Folds a thread's live run events into app events. Each model step's text is one draft, because
 * each step's text is delivered as one message (`speechMode: 'direct'`); the gateway claims the
 * matching draft when it sends. In `narrated` mode step text is private, so nothing is streamed.
 */
export class LiveFolder {
  private drafts: { id: string; raw: string; shown: string }[] = [];
  private open: { id: string; raw: string; shown: string } | null = null;
  private typing: { on: boolean; activity?: string } = { on: false };
  private runId = '';
  private running = false;
  private step = 0;
  /** The task the next run was asked about, then the ones this run is about, by id. */
  private next: MessageTask | null = null;
  private tasks = new Map<string, MessageTask>();

  constructor(
    private readonly emit: (e: AppEvent) => void,
    private readonly streamText: boolean,
  ) {}

  /** What a newly connected app needs to catch up. */
  snapshot(): AppEvent[] {
    return [
      ...this.drafts
        .filter((d) => d.shown)
        .map((d) => ({ type: 'draft' as const, id: d.id, text: d.shown })),
      { type: 'typing', ...this.typing },
    ];
  }

  handle(ev: LiveEvent): void {
    if (ev.type === 'status' && ev.run.status === 'running') {
      this.running = true;
      if (ev.run.runId !== this.runId) {
        this.clearDrafts();
        this.runId = ev.run.runId;
        this.tasks.clear();
        if (this.next) this.touched(this.next);
        this.next = null;
        this.setTyping(true);
      }
    } else if (ev.type === 'done') {
      // A run that failed can be reported after the one that replaces it has started.
      if (this.runId && ev.run.runId !== this.runId) return;
      this.running = false;
      this.tasks.clear();
      this.clearDrafts();
      this.setTyping(false);
    } else if (ev.type === 'chunk') this.chunk(ev.chunk);
  }

  /** They sent something, about this task or none. */
  asked(task: MessageTask | null): void {
    if (this.running && task) this.touched(task);
    else this.next = task;
  }

  /** This run is about this task. */
  touched({ id, title }: MessageTask): void {
    this.tasks.set(id, { id, title });
  }

  /** The task to label a message with: only when the run is about exactly one. */
  about(): MessageTask | null {
    return this.running && this.tasks.size === 1 ? [...this.tasks.values()][0]! : null;
  }

  setTyping(on: boolean, activity?: string): void {
    if (this.typing.on === on && this.typing.activity === activity) return;
    this.typing = { on, ...(activity ? { activity } : {}) };
    this.emit({ type: 'typing', ...this.typing });
  }

  /**
   * A message went out. Returns the draft it was streamed as, if any. Mid-run this leaves typing
   * alone: "on it" is often delivered after the tool it announces has already started.
   */
  sent(text: string): string | undefined {
    const draftId = this.claim(text);
    if (!this.running) this.setTyping(false);
    return draftId;
  }

  private claim(text: string): string | undefined {
    const i = this.drafts.findIndex(
      (d) => finalizeSpeech(d.raw, 'speaker').final.trim() === text.trim(),
    );
    if (i < 0) return undefined;
    const [draft] = this.drafts.splice(i, 1);
    if (this.open === draft) this.open = null;
    return draft!.id;
  }

  private chunk(c: UIMessageChunk): void {
    if (c.type === 'start-step') {
      this.open = null;
      this.step += 1;
      this.setTyping(true);
    } else if (c.type === 'text-delta' && this.streamText) {
      if (!this.open) {
        this.open = { id: `${this.runId}-${this.step}`, raw: '', shown: '' };
        this.drafts.push(this.open);
      }
      this.open.raw += c.delta;
      const shown = visibleDraft(this.open.raw);
      if (shown === this.open.shown) return;
      this.open.shown = shown;
      if (shown) {
        this.setTyping(false);
        this.emit({ type: 'draft', id: this.open.id, text: shown });
      } else this.emit({ type: 'discard', id: this.open.id });
    } else if (c.type === 'tool-input-start' || c.type === 'tool-input-available') {
      this.setTyping(true, activityFor(c.toolName));
    }
  }

  private clearDrafts(): void {
    for (const d of this.drafts) if (d.shown) this.emit({ type: 'discard', id: d.id });
    this.drafts = [];
    this.open = null;
    this.step = 0;
  }
}
