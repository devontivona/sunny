import type { UIMessageChunk } from 'ai';
import { beforeEach, describe, expect, it } from 'vitest';
import type { LiveRun } from '../observability/live.js';
import { LiveFolder, activityFor, visibleDraft, type AppEvent } from './live.js';

let events: AppEvent[];
let live: LiveFolder;
const run = (runId = 'r1', status: LiveRun['status'] = 'running') => ({ runId, status }) as LiveRun;
const chunk = (c: Partial<UIMessageChunk>) =>
  live.handle({ type: 'chunk', chunk: c as UIMessageChunk });
const say = (delta: string) => chunk({ type: 'text-delta', id: 't', delta });
const drafts = () => events.filter((e) => e.type === 'draft');

beforeEach(() => {
  events = [];
  live = new LiveFolder((e) => events.push(e), true);
  live.handle({ type: 'status', run: run() });
  chunk({ type: 'start-step' });
});

describe('visibleDraft', () => {
  it('holds back anything that could be the start of the silence token', () => {
    expect(visibleDraft('<no-')).toBe('');
    expect(visibleDraft('Done! <')).toBe('Done!');
    expect(visibleDraft('1 < 2')).toBe('1 < 2');
    expect(visibleDraft('ok <no-reply/>')).toBe('');
  });
});

describe('LiveFolder', () => {
  it('streams growing text and lets the sent message claim its draft', () => {
    say('Hel');
    say('lo ');
    say('there');
    expect(drafts().map((e) => e.text)).toEqual(['Hel', 'Hello', 'Hello there']);
    expect(live.sent('Hello there')).toBe(drafts()[0]!.id);
    live.handle({ type: 'done', run: run('r1', 'finished') });
    expect(events.some((e) => e.type === 'discard')).toBe(false);
  });

  it('never shows a silent reply', () => {
    for (const d of ['<no', '-reply', '/>']) say(d);
    live.handle({ type: 'done', run: run('r1', 'finished') });
    expect(drafts()).toEqual([]);
  });

  it('withdraws a draft that turns out to be silent', () => {
    say('Sure. ');
    say('<no-reply/>');
    expect(events.at(-1)).toMatchObject({ type: 'discard' });
  });

  it('gives each step its own draft, and does not match an unrelated send', () => {
    say('On it.');
    chunk({ type: 'tool-input-start', toolCallId: 'c', toolName: 'bash' });
    chunk({ type: 'start-step' });
    say('All done.');
    expect(new Set(drafts().map((e) => e.id)).size).toBe(2);
    expect(live.sent('A scheduled reminder')).toBeUndefined();
    expect(live.sent('On it.')).toBe(drafts()[0]!.id);
    expect(live.sent('All done.')).toBe(drafts()[1]!.id);
  });

  it('shows activity during tools and stops when the run ends', () => {
    chunk({ type: 'tool-input-start', toolCallId: 'c', toolName: 'home-assistant__turn_on' });
    expect(events.at(-1)).toEqual({ type: 'typing', on: true, activity: 'Using home assistant' });
    live.handle({ type: 'done', run: run('r1', 'finished') });
    expect(events.at(-1)).toEqual({ type: 'typing', on: false });
  });

  it('keeps showing activity when the message announcing a tool lands after it starts', () => {
    say('On it.');
    chunk({ type: 'tool-input-start', toolCallId: 'c', toolName: 'recall_history' });
    live.sent('On it.');
    expect(events.at(-1)).toEqual({ type: 'typing', on: true, activity: 'Checking memory' });
  });

  it('streams no private working notes in narrated mode', () => {
    events = [];
    const narrated = new LiveFolder((e) => events.push(e), false);
    narrated.handle({
      type: 'chunk',
      chunk: { type: 'text-delta', id: 't', delta: 'private' } as UIMessageChunk,
    });
    expect(events).toEqual([]);
  });

  it('snapshots unfinished drafts for a phone that reconnects', () => {
    say('Halfway');
    expect(live.snapshot()).toEqual([
      expect.objectContaining({ type: 'draft', text: 'Halfway' }),
      { type: 'typing', on: false },
    ]);
  });
});

it('describes tools without exposing their input', () => {
  expect(activityFor('bash')).toBe('Working on it');
  expect(activityFor('recall_history')).toBe('Checking memory');
});

describe('which task a message is about', () => {
  const ferry = { id: 'aaaaaaaa', title: 'Book the ferry' };
  const lamp = { id: 'bbbbbbbb', title: 'Return the lamp' };
  const next = (id: string) => live.handle({ type: 'status', run: run(id) });
  const done = (id: string) => live.handle({ type: 'done', run: run(id, 'finished') });

  it('is the one the run was asked about, for that run only', () => {
    done('r1');
    live.asked(ferry);
    expect(live.about()).toBeNull();
    next('r2');
    expect(live.about()).toEqual(ferry);
    done('r2');
    next('r3');
    expect(live.about()).toBeNull();
  });

  it('is the one the run changed, unless it changed several', () => {
    live.touched(ferry);
    live.touched({ ...ferry });
    expect(live.about()).toEqual(ferry);
    live.touched(lamp);
    expect(live.about()).toBeNull();
  });

  it('is none once they have moved on to something else', () => {
    done('r1');
    live.asked(ferry);
    live.asked(null);
    next('r2');
    expect(live.about()).toBeNull();
  });
});
