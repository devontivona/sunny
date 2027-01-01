import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, type TestDb } from '../../tests/db.js';
import { makeConfig } from '../../tests/factories.js';
import { accountOfThread, initAccounts } from '../accounts/index.js';
import { resolveInboundMediaParts } from '../agent/turn.js';
import { signSession } from '../dashboard/auth/session.js';
import { AuthStore } from '../dashboard/auth/store.js';
import { accessRequests, appDevices, messages } from '../db/schema.js';
import { videoSheetPath } from '../gateway/media.js';
import { ConversationStore } from '../gateway/store.js';
import type { ChannelEvent } from '../gateway/types.js';
import { getLiveBus } from '../observability/live.js';
import { AppAuth } from './auth.js';
import { AppGateway } from './gateway.js';
import type { AppEvent } from './live.js';
import { appPerson, OWNER_THREAD, parsePhone } from './people.js';
import { appMediaPath, attachmentRef, finishMedia, newMediaPath, parseRange } from './media.js';

const config = makeConfig({
  speechMode: 'direct',
  owner: { name: 'Devon', identities: ['+15550000001', 'U0OWNER'] },
  family: [{ name: 'Kate', identities: ['+1 (555) 000-0002'] }],
});
const owner = appPerson(config, 'owner')!;
const kate = appPerson(config, '+15550000002')!;

let tdb: TestDb;
let dir: string;
let app: AppGateway;
const push = vi.fn(async (_tokens: string[], _body: string): Promise<string[]> => []);
const inbound = vi.fn(async (_event: ChannelEvent) => {});
const transcribe = vi.fn(async (_dir: string, _path: string) => 'book the ferry');

const ffmpeg = (...args: string[]) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args]);
const makeVideo = (path: string) =>
  ffmpeg(
    '-f',
    'lavfi',
    '-i',
    'testsrc=duration=2:size=320x240:rate=10',
    '-pix_fmt',
    'yuv420p',
    path,
  );
const makeImage = (path: string) => execFileSync('convert', ['-size', '60x40', 'xc:orange', path]);

function newApp() {
  const gateway = new AppGateway({
    config: { ...config, runtimeDir: dir },
    store: new ConversationStore(tdb.db, 30),
    db: tdb.db,
    push,
    transcribe,
  });
  gateway.onInbound(inbound);
  return gateway;
}

beforeEach(async () => {
  tdb = await createTestDb();
  await initAccounts(tdb.db, config);
  dir = mkdtempSync(join(tmpdir(), 'sunny-app-'));
  push.mockClear();
  inbound.mockClear();
  transcribe.mockReset().mockResolvedValue('book the ferry');
  app = newApp();
});
afterEach(async () => {
  await tdb.teardown();
  rmSync(dir, { recursive: true, force: true });
});

describe('tasks', () => {
  it('tells only the apps that know about tasks, and only that person', async () => {
    const seen: Record<string, string[]> = { new: [], old: [], kate: [] };
    const watch = (who: string, threadId: string, tasks: boolean) =>
      app.follow(threadId, who, 0, (e) => seen[who]!.push(e.type), { tasks });
    await watch('new', OWNER_THREAD, true);
    await watch('old', OWNER_THREAD, false);
    await watch('kate', kate.threadId, true);
    app.tasksChanged(OWNER_THREAD);
    expect(seen.new).toContain('tasks');
    expect(seen.old).not.toContain('tasks');
    expect(seen.kate).not.toContain('tasks');
  });

  it('tells Sunny which task a message is about, and shows the person only their words', async () => {
    const task = { id: 'abcd1234', title: 'Book the ferry' };
    const sent = await app.receive(owner, { id: 'client-id-9', text: 'go', media: [], task });
    expect(sent).toMatchObject({ text: 'go', task });
    const [row] = await tdb.db.select().from(messages);
    expect(row!.text).toBe('[About the task "Book the ferry" (abcd1234)]\ngo');
  });
});

describe('a tap on a task', () => {
  const task = { id: 'abcd1234', title: 'Book the ferry' };
  const part = { type: 'data-task-action', data: { action: 'done', note: 'Kate did' } } as const;

  it('reaches Sunny once, with their authority, and shows as what they did', async () => {
    await app.tap(owner, 'tap-1', { task, part, text: 'I did it' });
    await app.tap(owner, 'tap-1', { task, part, text: 'I did it' });
    expect(inbound).toHaveBeenCalledTimes(1);
    const rows = await tdb.db.select().from(messages);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ isOwner: true, text: 'I did it' });
    const shown = await app.history(OWNER_THREAD, 10);
    expect(shown).toHaveLength(1);
    expect(shown[0]).toMatchObject({ role: 'user', text: '', task, parts: [part] });
  });

  it('can be shown without waking Sunny', async () => {
    await app.tap(owner, 'tap-2', { task, part, text: null });
    expect(inbound).not.toHaveBeenCalled();
    expect(await app.history(OWNER_THREAD, 10)).toHaveLength(1);
  });

  it('labels the reply with the task', async () => {
    await app.start();
    await app.tap(owner, 'tap-3', { task, part, text: 'I did it' });
    const bus = getLiveBus();
    bus.registerTurn({ runId: 'tap-run', threadId: OWNER_THREAD, kind: 'conversation' } as never);
    await app.send(OWNER_THREAD, { text: 'All set' });
    bus.finishTurn('tap-run', 'finished');
    await app.send(OWNER_THREAD, { text: 'Unrelated' });
    const [, reply, later] = await app.history(OWNER_THREAD, 10);
    expect(reply).toMatchObject({ text: 'All set', task });
    expect(later!.task).toBeNull();
  });
});

describe('conversation', () => {
  it('accepts a retried message once, as the owner', async () => {
    await app.receive(owner, { id: 'client-id-1', text: 'hi', media: [] });
    await app.receive(owner, { id: 'client-id-1', text: 'hi', media: [] });
    expect(inbound).toHaveBeenCalledTimes(1);
    const rows = await tdb.db.select().from(messages);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ channel: 'app', threadId: OWNER_THREAD, isOwner: true });
  });

  it('replays what a phone missed, then follows live', async () => {
    await app.send(OWNER_THREAD, { text: 'one' }, { persist: false });
    const [first] = await app.history(OWNER_THREAD, 10);
    await app.send(OWNER_THREAD, { text: 'two' }, { persist: false });
    const seen: AppEvent[] = [];
    const stop = await app.follow(OWNER_THREAD, 'device', first!.seq, (e) => seen.push(e));
    await app.send(OWNER_THREAD, { text: 'three' }, { persist: false });
    stop();
    await app.send(OWNER_THREAD, { text: 'four' }, { persist: false });
    const texts = seen.flatMap((e) => (e.type === 'message' ? [e.message.text] : []));
    expect(texts).toEqual(['two', 'three']);
    expect(seen.map((e) => e.type)).toContain('ready');
  });

  it('pushes only to phones that are not watching, and forgets dead tokens', async () => {
    const devices = await tdb.db
      .insert(appDevices)
      .values([
        { pushToken: 'watching', identity: 'owner' },
        { pushToken: 'away', identity: 'owner' },
        { pushToken: 'out', identity: 'owner', revoked: true },
      ])
      .returning();
    const stop = await app.follow(OWNER_THREAD, devices[0]!.id, 0, () => {});
    push.mockResolvedValueOnce(['away']);
    await app.send(OWNER_THREAD, { text: 'ping' });
    await vi.waitFor(async () => {
      const [away] = await tdb.db
        .select()
        .from(appDevices)
        .where(eq(appDevices.id, devices[1]!.id));
      expect(away!.pushToken).toBeNull();
    });
    expect(push).toHaveBeenCalledWith(['away'], 'ping');
    stop();
  });
});

describe('two people', () => {
  it('keeps their conversations, live events and notifications apart', async () => {
    await tdb.db.insert(appDevices).values([
      { pushToken: 'devon', identity: 'owner' },
      { pushToken: 'nobody' },
      { pushToken: 'kate', identity: kate.accountId },
      { pushToken: 'stranger', identity: '+15559999999' }, // no longer on the roster
    ]);
    const devonSaw: AppEvent[] = [];
    const stop = await app.follow(OWNER_THREAD, 'd', 0, (e) => devonSaw.push(e));
    devonSaw.length = 0;
    await app.receive(kate, { id: 'from-kate', text: 'surprise party', media: [] });
    await app.send(kate.threadId, { text: 'shh' });
    stop();
    expect(devonSaw).toEqual([]);
    expect(await app.history(OWNER_THREAD, 10)).toEqual([]);
    expect((await app.history(kate.threadId, 10)).map((m) => m.text)).toEqual([
      'surprise party',
      'shh',
    ]);
    await vi.waitFor(() => expect(push).toHaveBeenCalledWith(['kate'], 'shh'));
    expect(inbound).toHaveBeenCalledWith(
      expect.objectContaining({ senderName: 'Kate', isOwner: false, senderRole: 'owner' }),
    );
    await expect(app.receive(owner, { id: 'from-kate', text: 'x', media: [] })).rejects.toThrow(
      /another conversation/,
    );
  });

  it('frames the thread as theirs, but relays texts to iMessage', async () => {
    expect((await accountOfThread(tdb.db, config, kate.threadId))?.name).toBe('Kate');
    expect((await accountOfThread(tdb.db, config, OWNER_THREAD))?.name).toBe('Devon');
    await app.receive(kate, { id: 'from-kate', text: 'hi', media: [] });
    const store = new ConversationStore(tdb.db, 30);
    expect(await store.findDmThreadForSender(kate.accountId)).toBeNull();
  });

  it('resolves typed numbers against the roster', () => {
    expect(parsePhone('(555) 000-0002')).toBe('+15550000002');
    expect(parsePhone('1 555 000 0002')).toBe('+15550000002');
    expect(parsePhone('+44 20 7946 0958')).toBe('+442079460958');
    expect(parsePhone('Kate')).toBeNull();
    expect(appPerson(config, '+15550000001')).toMatchObject({ role: 'owner', name: 'Devon' });
    expect(appPerson(config, '+15559999999')).toBeNull();
  });
});

describe('media', () => {
  it('sends an image and a video, with posters', async () => {
    makeImage(join(dir, 'a.png'));
    makeVideo(join(dir, 'b.mp4'));
    for (const f of ['a.png', 'b.mp4'])
      await app.send(OWNER_THREAD, {
        text: '',
        attachment: { pathOrUrl: join(dir, f), required: true },
      });
    const [image, video] = (await app.history(OWNER_THREAD, 10)).map((m) => m.media[0]!);
    expect(image).toMatchObject({ kind: 'image', width: 60, height: 40, mediaType: 'image/png' });
    expect(video).toMatchObject({ kind: 'video', width: 320, height: 240, mediaType: 'video/mp4' });
    expect(video!.duration).toBeCloseTo(2, 0);
  });

  it('converts a video an iPhone cannot play', async () => {
    const src = join(dir, 'c.webm');
    makeVideo(src);
    const r = await app.send(OWNER_THREAD, {
      text: '',
      attachment: { pathOrUrl: src, required: true },
    });
    expect(r.media).toMatchObject({ mediaType: 'video/mp4', kind: 'video' });
  });

  it('delivers nothing when a required attachment is not media', async () => {
    const bad = join(dir, 'bad.mp4');
    writeFileSync(bad, 'not a video');
    const r = await app.send(OWNER_THREAD, {
      text: 'look',
      attachment: { pathOrUrl: bad, required: true },
    });
    expect(r.mediaError).toBeTruthy();
    expect(await app.history(OWNER_THREAD, 10)).toEqual([]);
  });

  it('never lets what is being sent make this host open something else', async () => {
    const hits: string[] = [];
    const server = createServer((req, res) => {
      hits.push(req.url!);
      res.end('private');
    }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    const here = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const real = join(dir, 'real.mp4');
    makeVideo(real);
    const playlist = join(dir, 'list.mp4');
    writeFileSync(playlist, `#EXTM3U\n#EXTINF:2,\n${here}/segment\n#EXTINF:2,\n${real}\n`);
    const concat = join(dir, 'concat.mp4');
    writeFileSync(concat, `ffconcat version 1.0\nfile ${real}\n`);
    for (const pathOrUrl of [`${here}/a.png`, 'http://[::1]/a.png', playlist, concat]) {
      const r = await app.send(OWNER_THREAD, {
        text: '',
        attachment: { pathOrUrl, required: true },
      });
      expect(r.mediaError, pathOrUrl).toBeTruthy();
    }
    server.close();
    expect(hits).toEqual([]);
    expect(await app.history(OWNER_THREAD, 10)).toEqual([]);
  });

  it('shows the model sampled frames of an uploaded video', async () => {
    const path = newMediaPath(dir, 'video/mp4');
    makeVideo(path);
    const media = await finishMedia(path, 'clip.mp4');
    expect(existsSync(videoSheetPath(path))).toBe(true);
    const parts = resolveInboundMediaParts([
      { type: 'data-attachment', id: 'x', data: attachmentRef(dir, media) },
    ] as Parameters<typeof resolveInboundMediaParts>[0]);
    expect(parts.map((p) => p.type)).toEqual(['text', 'text', 'file']);
  });

  it('stores a mislabeled photo as what it really is', async () => {
    const path = newMediaPath(dir, 'image/jpeg');
    makeImage(`png:${path}`);
    const media = await finishMedia(path, 'photo.jpg');
    expect(media.mediaType).toBe('image/png');
    expect(readFileSync(appMediaPath(dir, media.id)!).subarray(1, 4).toString()).toBe('PNG');
  });

  it('rejects path traversal and unsupported types', () => {
    expect(appMediaPath(dir, '../../../etc/passwd')).toBeNull();
    expect(() => newMediaPath(dir, 'image/svg+xml')).toThrow(/unsupported/);
  });

  it('parses byte ranges the way AVPlayer asks for them', () => {
    expect(parseRange('bytes=0-1', 100)).toEqual({ start: 0, end: 1 });
    expect(parseRange('bytes=50-', 100)).toEqual({ start: 50, end: 99 });
    expect(parseRange('bytes=-10', 100)).toEqual({ start: 90, end: 99 });
    expect(parseRange('bytes=100-', 100)).toBe('invalid');
    expect(parseRange(null, 100)).toBeNull();
  });
});

describe('voice memos', () => {
  const memo = async () => {
    const path = newMediaPath(dir, 'audio/mp4');
    ffmpeg('-f', 'lavfi', '-i', 'sine=duration=2', path);
    return finishMedia(path, 'memo.m4a');
  };
  /** What Sunny was told, in order. */
  const heard = async () => inbound.mock.calls.map(([event]) => event.text);

  it('shows at once, then reaches Sunny as words', async () => {
    const seen: AppEvent[] = [];
    await app.follow(OWNER_THREAD, 'd', 0, (e) => seen.push(e));
    const media = await memo();
    expect(media).toMatchObject({ kind: 'audio', mediaType: 'audio/mp4' });
    expect(media.duration).toBeCloseTo(2, 0);
    const sent = await app.receive(owner, { id: 'memo-1', text: '', media: [media] });
    expect(sent.media[0]!.transcript).toBeUndefined();
    await vi.waitFor(() => expect(seen.filter((e) => e.type === 'message')).toHaveLength(2));
    expect((await app.history(OWNER_THREAD, 10))[0]!.media[0]!.transcript).toBe('book the ferry');
    expect(await heard()).toEqual([
      expect.stringMatching(/^\[Voice memo, 0:02.*\]\nbook the ferry$/),
    ]);
    expect(inbound).toHaveBeenCalledTimes(1);
  });

  it('keeps what was sent after it in order', async () => {
    let finish!: (text: string) => void;
    transcribe.mockReturnValueOnce(new Promise((r) => (finish = r)));
    await app.receive(owner, { id: 'memo-1', text: '', media: [await memo()] });
    await app.receive(owner, { id: 'after-1', text: 'and a taxi', media: [] });
    expect(await heard()).toEqual([]);
    finish('book the ferry');
    await vi.waitFor(async () => expect(await heard()).toHaveLength(2));
    expect((await heard())[1]).toBe('and a taxi');
    // Nothing left to wait for.
    await vi.waitFor(async () => {
      expect((await app.history(OWNER_THREAD, 10))[0]!.media[0]!.transcript).toBeTruthy();
    });
  });

  it('can be sent again when transcribing it failed', async () => {
    transcribe.mockRejectedValueOnce(new Error('no model'));
    const input = { id: 'memo-1', text: '', media: [await memo()] };
    await app.receive(owner, input);
    const shown = async () => (await app.history(OWNER_THREAD, 10))[0]!.media[0]!;
    await vi.waitFor(async () => expect((await shown()).untranscribed).toBe(true));
    expect(inbound).not.toHaveBeenCalled();
    await app.receive(owner, input);
    await vi.waitFor(async () => expect((await shown()).transcript).toBe('book the ferry'));
    expect((await shown()).untranscribed).toBeUndefined();
    expect(inbound).toHaveBeenCalledTimes(1);
  });

  it('does not wake Sunny for silence', async () => {
    transcribe.mockResolvedValueOnce('');
    await app.receive(owner, { id: 'memo-1', text: '', media: [await memo()] });
    await vi.waitFor(async () =>
      expect((await app.history(OWNER_THREAD, 10))[0]!.media[0]!.transcript).toBe(''),
    );
    expect(inbound).not.toHaveBeenCalled();
  });

  it('survives a restart, once', async () => {
    transcribe.mockReturnValueOnce(new Promise(() => {}));
    await app.receive(owner, { id: 'memo-1', text: '', media: [await memo()] });
    await app.receive(owner, { id: 'after-1', text: 'and a taxi', media: [] });
    await newApp().start();
    await vi.waitFor(async () => expect(await heard()).toHaveLength(2));
    expect((await heard())[0]).toContain('book the ferry');
    await vi.waitFor(async () =>
      expect((await app.history(OWNER_THREAD, 10))[0]!.media[0]!.transcript).toBeTruthy(),
    );
    await newApp().start();
    expect(transcribe).toHaveBeenCalledTimes(2);
    expect(inbound).toHaveBeenCalledTimes(2);
  });

  it('refuses a file with no sound in it', async () => {
    const path = newMediaPath(dir, 'audio/mp4');
    writeFileSync(path, 'not audio');
    await expect(finishMedia(path, 'x.m4a')).rejects.toThrow(/not a readable audio/);
    expect(existsSync(path)).toBe(false);
  });
});

describe('pairing', () => {
  const secret = 'test-secret';

  it('needs approval, then issues one working token', async () => {
    const auth = new AppAuth(tdb.db, secret);
    const { pairToken, code } = await auth.begin('iPhone Duo', kate.accountId);
    expect(code).toMatch(/^\d{4}$/);
    expect(await auth.poll(pairToken)).toEqual({ state: 'pending' });
    const [req] = await tdb.db.select().from(accessRequests);
    await new AuthStore(tdb.db).approveRequest(req!.id);
    const ok = await auth.poll(pairToken);
    if (ok.state !== 'approved') throw new Error('expected approval');
    expect(await auth.poll(pairToken)).toEqual({ state: 'expired' });

    const device = await auth.device(`Bearer ${ok.token}`);
    expect(device).toMatchObject({ deviceHint: 'iPhone Duo', identity: kate.accountId });
    await auth.update(device!.id, { revoked: true });
    expect(await auth.device(`Bearer ${ok.token}`)).toBeNull();
  });

  it('never lets an app approval open the dashboard, or the reverse', async () => {
    const auth = new AppAuth(tdb.db, secret);
    const requests = new AuthStore(tdb.db);
    await auth.begin('iPhone', kate.accountId);
    const [appRequest] = await tdb.db.select().from(accessRequests);
    await requests.approveRequest(appRequest!.id);
    expect(await requests.getDashboardRequest(appRequest!.id)).toBeNull();

    const browser = await requests.createRequest('Safari');
    await requests.approveRequest(browser.id);
    expect(await requests.getDashboardRequest(browser.id)).not.toBeNull();
    const forged = signSession(browser.id, `${secret}:app-pair`);
    expect(await auth.poll(forged)).toEqual({ state: 'expired' });
  });

  it('rejects tokens signed for the dashboard', async () => {
    const auth = new AppAuth(tdb.db, secret);
    const [device] = await tdb.db.insert(appDevices).values({}).returning();
    expect(await auth.device(`Bearer ${signSession(device!.id, secret)}`)).toBeNull();
    expect(await auth.device(undefined)).toBeNull();
  });
});
