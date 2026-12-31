import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, type TestDb } from '../../tests/db.js';
import { resolveInboundMediaParts } from '../agent/turn.js';
import type { SunnyConfig } from '../config/index.js';
import { signSession } from '../dashboard/auth/session.js';
import { AuthStore } from '../dashboard/auth/store.js';
import { accessRequests, appDevices, messages } from '../db/schema.js';
import { videoSheetPath } from '../gateway/media.js';
import { ConversationStore } from '../gateway/store.js';
import { AppAuth } from './auth.js';
import { APP_THREAD, AppGateway } from './gateway.js';
import type { AppEvent } from './live.js';
import { appMediaPath, attachmentRef, finishMedia, newMediaPath, parseRange } from './media.js';

let tdb: TestDb;
let dir: string;
let app: AppGateway;
const push = vi.fn(async (_tokens: string[], _body: string): Promise<string[]> => []);
const inbound = vi.fn(async () => {});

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

beforeEach(async () => {
  tdb = await createTestDb();
  dir = mkdtempSync(join(tmpdir(), 'sunny-app-'));
  push.mockClear();
  inbound.mockClear();
  app = new AppGateway({
    config: { runtimeDir: dir, speechMode: 'direct', owner: { name: 'Devon' } } as SunnyConfig,
    store: new ConversationStore(tdb.db, 30),
    db: tdb.db,
    push,
  });
  app.onInbound(inbound);
});
afterEach(async () => {
  await tdb.teardown();
  rmSync(dir, { recursive: true, force: true });
});

describe('conversation', () => {
  it('accepts a retried message once, as the owner', async () => {
    await app.receive({ id: 'client-id-1', text: 'hi', media: [] });
    await app.receive({ id: 'client-id-1', text: 'hi', media: [] });
    expect(inbound).toHaveBeenCalledTimes(1);
    const rows = await tdb.db.select().from(messages);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ channel: 'app', threadId: APP_THREAD, isOwner: true });
  });

  it('replays what a phone missed, then follows live', async () => {
    await app.send(APP_THREAD, { text: 'one' }, { persist: false });
    const [first] = await app.history(10);
    await app.send(APP_THREAD, { text: 'two' }, { persist: false });
    const seen: AppEvent[] = [];
    const stop = await app.follow('device', first!.seq, (e) => seen.push(e));
    await app.send(APP_THREAD, { text: 'three' }, { persist: false });
    stop();
    await app.send(APP_THREAD, { text: 'four' }, { persist: false });
    const texts = seen.flatMap((e) => (e.type === 'message' ? [e.message.text] : []));
    expect(texts).toEqual(['two', 'three']);
    expect(seen.map((e) => e.type)).toContain('ready');
  });

  it('pushes only to phones that are not watching, and forgets dead tokens', async () => {
    const devices = await tdb.db
      .insert(appDevices)
      .values([
        { pushToken: 'watching' },
        { pushToken: 'away' },
        { pushToken: 'out', revoked: true },
      ])
      .returning();
    const stop = await app.follow(devices[0]!.id, 0, () => {});
    push.mockResolvedValueOnce(['away']);
    await app.send(APP_THREAD, { text: 'ping' });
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

describe('media', () => {
  it('sends an image and a video, with posters', async () => {
    makeImage(join(dir, 'a.png'));
    makeVideo(join(dir, 'b.mp4'));
    for (const f of ['a.png', 'b.mp4'])
      await app.send(APP_THREAD, {
        text: '',
        attachment: { pathOrUrl: join(dir, f), required: true },
      });
    const [image, video] = (await app.history(10)).map((m) => m.media[0]!);
    expect(image).toMatchObject({ kind: 'image', width: 60, height: 40, mediaType: 'image/png' });
    expect(video).toMatchObject({ kind: 'video', width: 320, height: 240, mediaType: 'video/mp4' });
    expect(video!.duration).toBeCloseTo(2, 0);
  });

  it('converts a video an iPhone cannot play', async () => {
    const src = join(dir, 'c.webm');
    makeVideo(src);
    const r = await app.send(APP_THREAD, {
      text: '',
      attachment: { pathOrUrl: src, required: true },
    });
    expect(r.media).toMatchObject({ mediaType: 'video/mp4', kind: 'video' });
  });

  it('delivers nothing when a required attachment is not media', async () => {
    const bad = join(dir, 'bad.mp4');
    writeFileSync(bad, 'not a video');
    const r = await app.send(APP_THREAD, {
      text: 'look',
      attachment: { pathOrUrl: bad, required: true },
    });
    expect(r.mediaError).toBeTruthy();
    expect(await app.history(10)).toEqual([]);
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

describe('pairing', () => {
  const secret = 'test-secret';

  it('needs the owner’s approval, then issues one working token', async () => {
    const auth = new AppAuth(tdb.db, secret);
    const { pairToken, code } = await auth.begin('iPhone Duo');
    expect(code).toMatch(/^\d{4}$/);
    expect(await auth.poll(pairToken)).toEqual({ state: 'pending' });
    const [req] = await tdb.db.select().from(accessRequests);
    await new AuthStore(tdb.db).approveRequest(req!.id);
    const ok = await auth.poll(pairToken);
    if (ok.state !== 'approved') throw new Error('expected approval');
    expect(await auth.poll(pairToken)).toEqual({ state: 'expired' });

    const device = await auth.device(`Bearer ${ok.token}`);
    expect(device?.deviceHint).toContain('iPhone Duo');
    await auth.update(device!.id, { revoked: true });
    expect(await auth.device(`Bearer ${ok.token}`)).toBeNull();
  });

  it('rejects tokens signed for the dashboard', async () => {
    const auth = new AppAuth(tdb.db, secret);
    const [device] = await tdb.db.insert(appDevices).values({}).returning();
    expect(await auth.device(`Bearer ${signSession(device!.id, secret)}`)).toBeNull();
    expect(await auth.device(undefined)).toBeNull();
  });
});
