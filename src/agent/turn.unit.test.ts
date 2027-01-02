import { describe, expect, it } from 'vitest';
import type { ModelMessage, UIMessage } from 'ai';
import {
  buildTurnRecord,
  extractScratch,
  extractSends,
  groupSpeakerPrefix,
  rowToUIMessage,
  steerMessageText,
  resolveInboundMediaParts,
  toModelMessages,
  trimTrailingNonUser,
  usageOf,
} from './turn.js';
import { makeAssistantTurnPayload, makeStoredMessage } from '../../tests/factories.js';

describe('trimTrailingNonUser', () => {
  const user = (t: string): ModelMessage => ({ role: 'user', content: t });
  const assistant = (t: string): ModelMessage => ({ role: 'assistant', content: t });

  it('drops trailing assistant/tool messages back to the last user message', () => {
    const out = trimTrailingNonUser([user('a'), assistant('b'), user('c'), assistant('d')]);
    expect(out.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
  });

  it('returns empty when there is no user message', () => {
    expect(trimTrailingNonUser([assistant('only assistant')])).toEqual([]);
  });

  it('does not mutate its input', () => {
    const input = [user('a'), assistant('b')];
    trimTrailingNonUser(input);
    expect(input).toHaveLength(2);
  });
});

describe('extractScratch / extractSends', () => {
  it('extracts joined scratch text and each send_message text from a turn payload', () => {
    const turn = makeAssistantTurnPayload({
      scratch: 'thinking about it',
      sends: ['on it', 'here you go'],
    });
    expect(extractScratch(turn.parts)).toBe('thinking about it');
    expect(extractSends(turn.parts)).toEqual(['on it', 'here you go']);
  });

  it('scratch is empty for a send-only turn; sends is empty for a scratch-only turn', () => {
    expect(extractScratch(makeAssistantTurnPayload({ sends: ['hi'] }).parts)).toBe('');
    expect(extractSends(makeAssistantTurnPayload({ scratch: 'private' }).parts)).toEqual([]);
  });
});

describe('groupSpeakerPrefix', () => {
  it('names the speaker', () => {
    expect(groupSpeakerPrefix('Devon')).toBe('Devon: ');
    expect(groupSpeakerPrefix('Alex')).toBe('Alex: ');
  });

  it('is empty when there is no sender name', () => {
    expect(groupSpeakerPrefix(undefined)).toBe('');
  });
});

describe('steerMessageText', () => {
  it('prefixes the sender name in a group', () => {
    expect(steerMessageText('hey', 'Alex', true)).toBe('Alex: hey');
  });

  it('passes the text through unchanged in a DM (no prefix)', () => {
    expect(steerMessageText('hey', 'Alex', false)).toBe('hey');
  });

  it('does not prefix when there is no sender name, even in a group', () => {
    expect(steerMessageText('hey', undefined, true)).toBe('hey');
  });
});

describe('usageOf', () => {
  it('flattens AI-SDK usage to the persisted shape, defaulting missing fields to null', () => {
    expect(
      usageOf({
        inputTokens: 100,
        outputTokens: 20,
        totalTokens: 120,
        inputTokenDetails: { cacheReadTokens: 80, cacheWriteTokens: 10 },
      } as Parameters<typeof usageOf>[0]),
    ).toEqual({ in: 100, out: 20, cached: 80, cacheWrite: 10 });
  });

  it('maps absent token counts to null', () => {
    expect(usageOf({} as Parameters<typeof usageOf>[0])).toEqual({
      in: null,
      out: null,
      cached: null,
      cacheWrite: null,
    });
  });
});

describe('buildTurnRecord', () => {
  it('stamps D-MG9 metadata onto the assembled assistant message', () => {
    const assistant = makeAssistantTurnPayload({ scratch: 'note', sends: ['hi'] }) as UIMessage;
    const record = buildTurnRecord(assistant, assistant.parts, {
      model: 'claude-opus-4-8',
      usage: { in: 1, out: 2, cached: 3, cacheWrite: 4 },
      delivered: 'send_message',
      recovered: false,
      steps: 2,
      createdAt: '2026-06-27T00:00:00.000Z',
    });
    expect(record.parts).toBe(assistant.parts);
    expect(record.metadata).toMatchObject({
      model: 'claude-opus-4-8',
      delivered: 'send_message',
      recovered: false,
      steps: 2,
      createdAt: '2026-06-27T00:00:00.000Z',
      usage: { in: 1, out: 2, cached: 3, cacheWrite: 4 },
    });
  });

  it('preserves existing metadata on the assistant message', () => {
    const assistant = {
      ...(makeAssistantTurnPayload({ sends: ['hi'] }) as UIMessage),
      metadata: { id: 'abc' },
    };
    const record = buildTurnRecord(assistant, assistant.parts, {
      model: 'm',
      usage: { in: null, out: null, cached: null, cacheWrite: null },
      delivered: 'silence',
      recovered: true,
      steps: 0,
    });
    expect((record.metadata as Record<string, unknown>).id).toBe('abc');
    expect((record.metadata as Record<string, unknown>).recovered).toBe(true);
  });
});

describe('toModelMessages — strips reasoning (extended-thinking) parts from history', () => {
  it('drops reasoning/step-start so prior turns are not re-sent with thinking blocks', async () => {
    const payload = {
      id: 'a1',
      role: 'assistant',
      parts: [
        { type: 'step-start' },
        { type: 'reasoning', text: 'PRIVATE THINKING that must not be replayed' },
        { type: 'text', text: 'scratch note' },
        {
          type: 'tool-send_message',
          toolCallId: 's1',
          state: 'output-available',
          input: { text: 'hello there' },
          output: 'delivered',
        },
      ],
    };
    const row = makeStoredMessage({ role: 'assistant', text: 'hello there', payload });
    const json = JSON.stringify(await toModelMessages([row], false));
    expect(json).not.toContain('PRIVATE THINKING');
    expect(json).not.toContain('reasoning');
    expect(json).toContain('hello there'); // the send_message tool call survives
  });
});

describe('toModelMessages — an empty user message never reaches the API empty', () => {
  // 2026-07-12 incident: a carrier-side media failure stored an inbound row with empty text
  // and no attachment; it rendered to `content: []` and the Anthropic API 400'd every turn
  // whose window contained it ("user messages must have non-empty content").
  it('renders a no-content user row as a bracketed note', async () => {
    const row = makeStoredMessage({
      role: 'user',
      text: '',
      payload: { id: 'u1', role: 'user', parts: [{ type: 'text', text: '' }] },
    });
    const messages = await toModelMessages([row], false);
    const user = messages.find((m) => m.role === 'user');
    expect(user).toBeTruthy();
    const content = user!.content;
    expect(Array.isArray(content) ? content.length : content.trim().length).toBeGreaterThan(0);
    expect(JSON.stringify(content)).toContain('no readable content');
  });

  it('leaves normal user messages alone', async () => {
    const row = makeStoredMessage({
      role: 'user',
      text: 'hi there',
      payload: { id: 'u2', role: 'user', parts: [{ type: 'text', text: 'hi there' }] },
    });
    const messages = await toModelMessages([row], false);
    expect(JSON.stringify(messages)).toContain('hi there');
    expect(JSON.stringify(messages)).not.toContain('no readable content');
  });
});

describe('renderTranslatorParts — read-time rendering of relayed progress updates', () => {
  const payload = {
    id: 'a1',
    role: 'assistant',
    parts: [
      { type: 'text', text: 'working notes' },
      {
        type: 'tool-bash',
        toolCallId: 'b1',
        state: 'output-available',
        input: { command: 'ls' },
        output: 'ok',
      },
      { type: 'data-translator', data: { text: 'on it — checking now', step: 1 } },
      { type: 'text', text: 'here is the answer' },
    ],
  };

  it('attributed (default): renders each update as a bracketed text line naming the subject', async () => {
    const row = makeStoredMessage({ role: 'assistant', text: 'here is the answer', payload });
    const json = JSON.stringify(
      await toModelMessages([row], false, {
        translatorHistory: 'attributed',
        translatorSubject: 'Devon',
      }),
    );
    expect(json).toContain('progress update relayed to Devon');
    expect(json).toContain('on it — checking now');
    expect(json).not.toContain('data-translator');
  });

  it('excluded: strips the updates entirely (the A/B arm)', async () => {
    const row = makeStoredMessage({ role: 'assistant', text: 'here is the answer', payload });
    const json = JSON.stringify(
      await toModelMessages([row], false, {
        translatorHistory: 'excluded',
        translatorSubject: 'Devon',
      }),
    );
    expect(json).not.toContain('on it — checking now');
    expect(json).not.toContain('progress update relayed');
    expect(json).toContain('here is the answer'); // the rest of the turn survives
  });

  it('defaults to attributed with a generic subject when no options are passed', async () => {
    const row = makeStoredMessage({ role: 'assistant', text: 'here is the answer', payload });
    const json = JSON.stringify(await toModelMessages([row], false));
    expect(json).toContain('progress update relayed to the user');
  });
});

describe("toModelMessages — speechMode: 'direct' (history is what the person received)", () => {
  const tool = {
    type: 'tool-bash',
    toolCallId: 'b1',
    state: 'output-available',
    input: { command: 'save' },
    output: 'ok',
  };
  const render = async (parts: unknown[], metadata: object) =>
    JSON.stringify(
      await toModelMessages(
        [
          makeStoredMessage({
            role: 'assistant',
            text: 'x',
            payload: { role: 'assistant', parts, metadata },
          }),
        ],
        false,
        { speechMode: 'direct' },
      ),
    );

  it('older rows: hidden notes vanish, relayed updates vanish, no labels', async () => {
    const json = await render(
      [
        { type: 'text', text: 'hidden note' },
        { type: 'data-translator', data: { text: 'on it', step: 1 } },
        tool,
        { type: 'text', text: 'the reply' },
      ],
      { delivered: 'text' },
    );
    expect(json).not.toContain('hidden note');
    expect(json).not.toMatch(/relayed|private working note/);
    expect(json).not.toContain('on it');
    expect(json).toContain('the reply');
  });

  it('direct rows: mid-turn text stays, unsent text does not', async () => {
    const json = await render(
      [
        { type: 'text', text: 'looking now' },
        { type: 'data-unsent', data: { text: 'never arrived' } },
        tool,
        { type: 'text', text: 'the reply' },
      ],
      { delivered: 'text', speech: 'direct' },
    );
    expect(json).toContain('looking now');
    expect(json).not.toContain('never arrived');
  });
});

describe('toModelMessages — text written after a tool ran comes after its result', () => {
  // 2026-12-30: rows carry no step boundaries, so a past turn replayed as ONE assistant message
  // (`[tool-call, "Logged…"]`) followed by the result. That history taught the model to confirm
  // alongside the call, then end the turn with nothing.
  it.each(['direct', 'narrated'] as const)('%s', async (speechMode) => {
    const tool = (id: string) => ({
      type: 'tool-bash',
      toolCallId: id,
      state: 'output-available',
      input: { command: 'save' },
      output: 'ok',
    });
    const payload = {
      role: 'assistant',
      metadata: { delivered: 'text', speech: 'direct' },
      parts: [
        { type: 'text', text: 'on it' },
        tool('a'),
        tool('b'),
        { type: 'text', text: 'Logged.' },
      ],
    };
    const out = await toModelMessages(
      [makeStoredMessage({ role: 'assistant', text: 'Logged.', payload })],
      false,
      { speechMode },
    );
    expect(
      out.map((m) => [m.role, ...(m.content as Array<{ type: string }>).map((c) => c.type)]),
    ).toEqual([
      ['assistant', 'text', 'tool-call', 'tool-call'],
      ['tool', 'tool-result', 'tool-result'],
      ['assistant', 'text'],
    ]);
  });
});

describe('rowToUIMessage — legacy (pre-D-MG9, no payload) reconstruction', () => {
  it('reconstructs a legacy user row as a single text part', () => {
    const row = makeStoredMessage({ role: 'user', text: 'hello', payload: null });
    const msg = rowToUIMessage(row, false) as UIMessage;
    expect(msg.role).toBe('user');
    expect(msg.parts).toEqual([{ type: 'text', text: 'hello' }]);
  });

  it('prefixes the group speaker on a legacy user row', () => {
    const row = makeStoredMessage({
      role: 'user',
      text: 'hello',
      senderName: 'Alex',
      isOwner: false,
      payload: null,
    });
    const msg = rowToUIMessage(row, true) as UIMessage;
    expect(msg.parts).toEqual([{ type: 'text', text: 'Alex: hello' }]);
  });

  it('reconstructs a legacy assistant row as plain assistant text', () => {
    const row = makeStoredMessage({ role: 'assistant', text: 'prior reply', payload: null });
    const msg = rowToUIMessage(row, false) as UIMessage;
    expect(msg.role).toBe('assistant');
    expect(msg.parts).toEqual([{ type: 'text', text: 'prior reply' }]);
  });

  it('passes a D-MG9 payload row through untouched in a DM', () => {
    const payload = makeAssistantTurnPayload({ sends: ['hi'] });
    const row = makeStoredMessage({ role: 'assistant', text: 'hi', payload });
    expect(rowToUIMessage(row, false)).toBe(payload);
  });
});

describe('renderInterimNoteParts — undelivered interim text is marked in history replay', () => {
  const payload = {
    id: 'a2',
    role: 'assistant',
    parts: [
      { type: 'text', text: 'found a mis-registered CVV entry, removing it now' },
      {
        type: 'tool-bash',
        toolCallId: 'b1',
        state: 'output-available',
        input: { command: 'ls' },
        output: 'ok',
      },
      { type: 'text', text: 'All built and live.' },
    ],
    metadata: { delivered: 'text' },
  };

  it('wraps pre-boundary text as a private working note naming the subject; final text untouched', async () => {
    const row = makeStoredMessage({ role: 'assistant', text: 'All built and live.', payload });
    const json = JSON.stringify(
      await toModelMessages([row], false, { translatorSubject: 'Devon' }),
    );
    expect(json).toContain('private working note — not sent to Devon');
    expect(json).toContain('removing it now'); // content preserved inside the marker
    expect(json).toContain('All built and live.');
    expect(json).not.toContain('private working note — not sent to Devon: \\"All built');
  });

  it('does not wrap relayed translator updates (they WERE seen)', async () => {
    const withTranslator = {
      ...payload,
      parts: [
        payload.parts[0],
        { type: 'data-translator', data: { text: 'cleaning up a bad entry', step: 1 } },
        payload.parts[1],
        payload.parts[2],
      ],
    };
    const row = makeStoredMessage({
      role: 'assistant',
      text: 'All built and live.',
      payload: withTranslator,
    });
    const json = JSON.stringify(
      await toModelMessages([row], false, { translatorSubject: 'Devon' }),
    );
    expect(json).toContain('progress update relayed to Devon');
    expect(json).not.toContain('private working note — not sent to Devon: \\"[progress update');
  });

  it('skips fallback_text turns (the recovery backstop delivered FROM the narration)', async () => {
    const recovered = { ...payload, metadata: { delivered: 'fallback_text' } };
    const row = makeStoredMessage({ role: 'assistant', text: 'x', payload: recovered });
    const json = JSON.stringify(await toModelMessages([row], false));
    expect(json).not.toContain('private working note');
  });

  it('leaves a turn with no tool parts untouched (all its text is final)', async () => {
    const plain = {
      id: 'a3',
      role: 'assistant',
      parts: [{ type: 'text', text: 'just a reply' }],
      metadata: { delivered: 'text' },
    };
    const row = makeStoredMessage({ role: 'assistant', text: 'just a reply', payload: plain });
    const json = JSON.stringify(await toModelMessages([row], false));
    expect(json).not.toContain('private working note');
    expect(json).toContain('just a reply');
  });
});

describe('resolveInboundMediaParts — what a shown photo is called', () => {
  const path = `/h/media/app/${'a'.repeat(32)}.jpg`;
  const data = { path, mediaType: 'image/jpeg', kind: 'image', name: 'IMG_1.jpg', size: 3 };
  const parts = [{ type: 'data-attachment', data }] as unknown as UIMessage['parts'];
  const read = {
    readFile: () => Buffer.from('jpg'),
    prepareImage: (bytes: Buffer, mediaType: string) => ({ bytes, mediaType }),
  };

  it('is said just before it where files go by name, and nothing is added where they have paths', () => {
    const named = resolveInboundMediaParts(parts, { ...read, fileName: () => 'media:abc.jpg' });
    expect(named).toMatchObject([{ type: 'text', text: '[media:abc.jpg:]' }, { type: 'file' }]);
    expect(resolveInboundMediaParts(parts, read)).toMatchObject([{ type: 'file' }]);
  });
});
