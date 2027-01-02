import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, rmSync, statSync } from 'node:fs';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeWebStream } from 'node:stream/web';
import { createEventStream, defineEventHandler, getRequestIP, type H3Event } from 'nitro/h3';
import { AppAuth } from '../../../../src/app-channel/auth.js';
import { asAppGateway } from '../../../../src/app-channel/gateway.js';
import { accountsOf, OWNER_ACCOUNT_ID } from '../../../../src/accounts/directory.js';
import { deleteAccount } from '../../../../src/accounts/erase.js';
import { noRoomFor, ownMediaPath, recordMedia } from '../../../../src/app-channel/ownership.js';
import { appPerson, parsePhone } from '../../../../src/app-channel/people.js';
import { signInRoute } from '../../../../src/app-channel/signIn.js';
import {
  MAX_UPLOAD_BYTES,
  UnsupportedMediaError,
  appMediaPath,
  finishMedia,
  newMediaPath,
  parseRange,
  posterPath,
  removeMedia,
  type AppMedia,
} from '../../../../src/app-channel/media.js';
import { loadDashboardConfig } from '../../../../src/dashboard/config.js';
import {
  actOnTask,
  closedTasks,
  createTask,
  getTask,
  openTasks,
  taskPerson,
  updateTask,
  type Task,
  type TaskFields,
} from '../../../../src/tasks/index.js';
import { isDay, isTaskAction, type TaskAction } from '../../../../src/tasks/status.js';
import { aboutRoute } from '../../../../src/app-channel/about.js';
import { familyRoute } from '../../../../src/app-channel/families.js';
import { contentTypeForName, kindForMediaType } from '../../../../src/gateway/media.js';
import { sendblueDmThreadId } from '../../../../src/gateway/threadId.js';
import { logger } from '../../../../src/logger.js';
import { BodyTooBigError, readJson } from '../../../../src/net/jsonBody.js';
import { getRuntime } from '../../../../src/runtime.js';

/**
 * The Sunny iOS app's API (app-channel). Everything except signing in needs a device token. The app
 * acts as one account and reaches only what is that account's; this fails closed: no session secret, no channel.
 */

const log = logger('mobile-api');
const json = (status: number, body: unknown) => Response.json(body, { status });
const MESSAGE_ID = /^[A-Za-z0-9-]{8,64}$/;
const HEARTBEAT_MS = 15_000;

// CF-Connecting-IP is set by our own Cloudflare edge; X-Forwarded-For is forgeable (see the
// dashboard's clientIp).
const clientIp = (event: H3Event) =>
  event.req.headers.get('cf-connecting-ip') ?? getRequestIP(event) ?? 'unknown';

// Pairing texts someone, so cap how often a stranger can trigger it.
const pairHits = new Map<string, number[]>();
function pairingLimited(event: H3Event): boolean {
  const ip = clientIp(event);
  const now = Date.now();
  const recent = (key: string) => (pairHits.get(key) ?? []).filter((t) => now - t < 600_000);
  const mine = [...recent(ip), now];
  const all = [...recent('*'), now];
  pairHits.set(ip, mine);
  pairHits.set('*', all);
  return mine.length > 5 || all.length > 15;
}

export default defineEventHandler(async (event) => {
  const { req } = event;
  const url = new URL(req.url);
  const path = url.pathname.replace(/^\/mobile\/api\/?/, '');
  const route = `${req.method} ${path}`;
  const rt = await getRuntime();
  const { config, db, gateway } = rt;
  const app = asAppGateway(gateway);
  const { sessionSecret, publicUrl } = loadDashboardConfig();
  if (!app || !sessionSecret) return json(503, { error: 'the app channel is not configured' });
  const auth = new AppAuth(db, sessionSecret);
  const signedIn = await signInRoute(route, req, {
    db,
    config,
    secret: sessionSecret,
    ip: clientIp(event),
  });
  if (signedIn) return signedIn;

  try {
    if (route === 'POST pair') {
      const from = process.env.SENDBLUE_FROM_NUMBER;
      if (!from || !publicUrl) return json(503, { error: 'pairing is not configured' });
      if (pairingLimited(event)) return json(429, { error: 'Too many tries. Wait 10 minutes.' });
      const body = ((await readJson(req)) ?? {}) as {
        device?: unknown;
        phone?: unknown;
      };
      // The first version of the app doesn't ask for a number; it is always the owner.
      const phone = body.phone === undefined ? null : parsePhone(String(body.phone));
      if (body.phone !== undefined && !phone)
        return json(400, { error: 'That doesn’t look like a phone number.' });
      // Texted over iMessage, which is for owners.
      const person = appPerson(config, phone ?? OWNER_ACCOUNT_ID);
      const owner = person && accountsOf(config).byId(person.accountId);
      const number = phone ?? owner?.identities[0];
      if (owner?.role !== 'owner' || !number)
        return json(403, { error: 'Sunny doesn’t know that number.' });
      const hint = String(body.device ?? 'iPhone')
        .replace(/[^\w .,'()-]/g, '')
        .slice(0, 40);
      const pairing = await auth.begin(hint, owner.id);
      await gateway.send(
        sendblueDmThreadId(from, number),
        {
          text:
            `Someone wants to sign in to the Sunny app as you, on "${hint}". If that's you and the app ` +
            `shows code ${pairing.code}, tap to approve:\n${publicUrl}${pairing.approvePath}\n\n` +
            `If not, ignore this. It would let them read our app chat and talk to me as you.`,
        },
        { persist: false },
      );
      return { pairToken: pairing.pairToken, code: pairing.code };
    }
    if (route === 'GET pair') return await auth.poll(req.headers.get('x-pair-token') ?? '');

    const device = await auth.device(req.headers.get('authorization'));
    const person = device && appPerson(config, device.identity);
    const account = person && accountsOf(config).byId(person.accountId);
    const list = account && taskPerson(account);
    if (!person || !list) return json(401, { error: 'signed out' });

    const family = await familyRoute(
      route,
      req,
      rt,
      account,
      sessionSecret,
      publicUrl ?? undefined,
    );
    if (family) return family;

    const about = await aboutRoute(route, rt, account);
    if (about) return about;

    if (route === 'GET messages') {
      const before = Number(url.searchParams.get('before')) || undefined;
      const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 50, 1), 100);
      return { messages: await app.history(person.threadId, limit, before) };
    }

    if (route === 'POST messages') {
      const body = ((await readJson(req)) ?? {}) as {
        id?: unknown;
        text?: unknown;
        media?: unknown;
        taskId?: unknown;
      };
      const text = typeof body.text === 'string' ? body.text.trim() : '';
      const media = (Array.isArray(body.media) ? body.media : []) as AppMedia[];
      if (typeof body.id !== 'string' || !MESSAGE_ID.test(body.id))
        return json(400, { error: 'bad message id' });
      if ((!text && media.length === 0) || text.length > 20_000 || media.length > 10)
        return json(400, { error: 'empty or oversized message' });
      for (const m of media)
        if (typeof m?.id !== 'string' || !(await ownMediaPath(db, config, person.accountId, m.id)))
          return json(400, { error: 'unknown attachment' });
      const about =
        typeof body.taskId === 'string' ? await getTask(db, list.key, body.taskId) : null;
      return {
        message: await app.receive(person, {
          id: body.id,
          text,
          media: media.map(cleanMedia),
          task: about && { id: about.id, title: about.title },
        }),
      };
    }

    if (route === 'GET stream') {
      const stream = createEventStream(event);
      let stop: (() => void) | null = null;
      let closed = false;
      const beat = setInterval(() => void stream.push('{"type":"ping"}'), HEARTBEAT_MS);
      stream.onClosed(() => {
        closed = true;
        clearInterval(beat);
        stop?.();
      });
      void auth.update(device.id, { lastSeenAt: new Date() });
      void app
        .arrive(person)
        .catch((err) => log.error('welcome failed', { err: String(err) }))
        .then(() =>
          app.follow(
            person.threadId,
            device.id,
            Number(url.searchParams.get('after')) || 0,
            (e) => {
              if (!closed) void stream.push(JSON.stringify(e));
            },
            { tasks: url.searchParams.has('tasks'), close: () => void stream.close() },
          ),
        )
        .then((unfollow) => {
          stop = unfollow;
          if (closed) unfollow();
        })
        .catch((err) => {
          log.error('stream failed', { err: String(err) });
          void stream.close();
        });
      return stream.send();
    }

    if (route === 'GET tasks')
      return {
        tasks: [...(await openTasks(db, list.key)), ...(await closedTasks(db, list.key))],
      };
    if (route === 'POST tasks') {
      const input = taskInput((await readJson(req)) ?? {});
      if (typeof input === 'string') return json(400, { error: input });
      if (!input.fields.title) return json(400, { error: 'A task needs a title.' });
      // Writing one down is asking for it.
      const task = await createTask(
        db,
        list.key,
        { ...input.fields, title: input.fields.title, status: 'in_progress', source: 'You' },
        { id: input.id },
      );
      await app.tap(person, `task-${task.id}-created`, {
        task: { id: task.id, title: task.title },
        part: { type: 'data-task-action', data: { action: 'create' } },
        text: tapText('start', task, '', task),
      });
      app.tasksChanged(person.threadId);
      return { task };
    }
    const [, taskId, act] = /^POST tasks\/([0-9a-f]{8})(\/act)?$/.exec(route) ?? [];
    if (taskId) {
      const body = ((await readJson(req)) ?? {}) as Record<string, unknown>;
      if (!act) {
        const input = taskInput(body);
        if (typeof input === 'string') return json(400, { error: input });
        const task = await updateTask(db, list.key, taskId, input.fields);
        if (!task) return json(404, { error: 'That task is gone.' });
        app.tasksChanged(person.threadId);
        return { task };
      }
      const { action } = body;
      const note = typeof body.note === 'string' ? body.note.trim().slice(0, 1000) : '';
      if (!isTaskAction(action)) return json(400, { error: 'bad action' });
      const before = await getTask(db, list.key, taskId);
      if (!before) return json(404, { error: 'That task is gone.' });
      const task = await actOnTask(db, list.key, taskId, action, note);
      if (task) {
        const reopened = action === 'start' && before.status !== 'suggested';
        const shown = reopened ? 'reopen' : SHOWN[action];
        // Turning down an idea leaves nothing for Sunny to do.
        const silent = action === 'dismiss' && before.status === 'suggested';
        await app.tap(person, randomUUID(), {
          task: { id: task.id, title: task.title },
          part: { type: 'data-task-action', data: { action: shown, ...(note ? { note } : {}) } },
          text: silent ? null : tapText(action, task, note, before),
        });
      }
      app.tasksChanged(person.threadId);
      return { task: task ?? before };
    }

    if (route === 'POST media') {
      const full = await noRoomFor(db, config, account);
      if (full) return json(413, { error: full });
      return await upload(req, config.runtimeDir, (id) => recordMedia(db, person.accountId, id));
    }
    if (req.method === 'GET' && path.startsWith('media/')) {
      const file = await ownMediaPath(db, config, person.accountId, path.slice('media/'.length));
      const wanted = file && url.searchParams.has('poster') ? posterPath(file) : file;
      if (!wanted || !existsSync(wanted)) return json(404, { error: 'not found' });
      return serveFile(wanted, req.headers.get('range'));
    }

    if (route === 'POST push') {
      const { token } = ((await readJson(req)) ?? {}) as { token?: unknown };
      if (typeof token !== 'string' || !/^Expo(nent)?PushToken\[[\w-]+\]$/.test(token))
        return json(400, { error: 'bad push token' });
      await auth.update(device.id, { pushToken: token });
      return { ok: true };
    }
    if (route === 'POST logout') {
      await auth.update(device.id, { revoked: true, pushToken: null });
      return { ok: true };
    }
    if (route === 'DELETE account') {
      if (!(await deleteAccount(await getRuntime(), person.accountId)))
        return json(403, { error: 'You run this Sunny, so your account can’t be deleted here.' });
      return { ok: true };
    }
    return json(404, { error: 'not found' });
  } catch (err) {
    if (err instanceof BodyTooBigError) return json(413, { error: 'That’s too long to send.' });
    log.error('mobile api error', { route, err: String(err) });
    return json(500, { error: 'Something went wrong on Sunny’s side.' });
  }
});

/** How a tap in the Tasks tab is shown in the conversation. */
const SHOWN = { start: 'start', did_it: 'done', finish: 'done', dismiss: 'dismiss' } as const;

/** How a tap in the Tasks tab reads to Sunny. See the Tasks section of the system prompt. */
function tapText(action: TaskAction, task: Task, note: string, before: Task): string {
  const which = `the task "${task.title.replace(/\s+/g, ' ')}" (${task.id})`;
  const said = {
    start: `Start ${which}. Do it as the task describes.`,
    did_it: `I did what you asked for on ${which}. Carry on with anything left; if nothing is, close it without a message. Don't go looking for proof, but if your last note below says otherwise, ask me.`,
    finish: `${which} is already taken care of. Nothing left to do on it.`,
    dismiss: `I don't want ${which} done anymore. Drop it.`,
  }[action];
  // Tapping clears the ask, so say what it was, with the last note, so there is nothing to look up.
  const last = before.updates.filter((u) => u.by === 'sunny').at(-1)?.text;
  const known =
    action === 'did_it'
      ? `${before.ask ? `\nYou had asked: ${before.ask}` : ''}${last ? `\nYour last note on it: ${last}` : ''}`
      : '';
  return `[Tapped in the Tasks tab] ${said}${known}${note ? `\nWhat happened: ${note}` : ''}`;
}

/** The fields a phone may set, checked; or what is wrong with them. */
function taskInput(body: unknown): { id?: string; fields: TaskFields } | string {
  const b = (body ?? {}) as Record<string, unknown>;
  const fields: TaskFields = {};
  if (b.title !== undefined) {
    if (typeof b.title !== 'string' || !b.title.trim()) return 'A task needs a title.';
    fields.title = b.title;
  }
  if (b.description !== undefined) {
    if (typeof b.description !== 'string') return 'bad description';
    fields.description = b.description;
  }
  if (b.due !== undefined) {
    if (b.due !== null && !isDay(b.due)) return 'bad due date';
    fields.due = b.due as string | null;
  }
  if (b.id !== undefined && !/^[0-9a-f]{8}$/.test(String(b.id))) return 'bad task id';
  return { ...(b.id !== undefined ? { id: String(b.id) } : {}), fields };
}

/** Keep only known fields, with safe types: this is client input that gets stored and re-served. */
function cleanMedia(m: AppMedia): AppMedia {
  const mediaType = contentTypeForName(m.id);
  const kind = kindForMediaType(mediaType) as AppMedia['kind'];
  const size = (n: unknown) => Math.min(Math.max(Math.round(Number(n)) || 1, 1), 20_000);
  return {
    id: m.id,
    kind,
    mediaType,
    name: String(m.name ?? 'attachment').slice(0, 120),
    width: kind === 'audio' ? 0 : size(m.width),
    height: kind === 'audio' ? 0 : size(m.height),
    ...(Number(m.duration) > 0 ? { duration: Number(m.duration) } : {}),
    ...(kind === 'audio' && Array.isArray(m.levels)
      ? { levels: m.levels.slice(0, 100).map((n) => Math.min(Math.max(Number(n) || 0, 0), 1)) }
      : {}),
  };
}

async function upload(
  req: Request,
  runtimeDir: string,
  record: (id: string) => Promise<void>,
): Promise<Response> {
  let path: string | null = null;
  try {
    if (!req.body) return json(400, { error: 'empty upload' });
    path = newMediaPath(runtimeDir, req.headers.get('content-type') ?? '');
    let total = 0;
    const cap = new Transform({
      transform(chunk: Buffer, _enc, done) {
        total += chunk.length;
        done(total > MAX_UPLOAD_BYTES ? new UnsupportedMediaError('too big') : null, chunk);
      },
    });
    await pipeline(
      Readable.fromWeb(req.body as unknown as NodeWebStream),
      cap,
      createWriteStream(path),
    );
    const name = decodeURIComponent(req.headers.get('x-file-name') ?? '') || 'attachment';
    const media = await finishMedia(path, name.slice(0, 120));
    await record(media.id).catch((err: unknown) => {
      removeMedia(appMediaPath(runtimeDir, media.id)!);
      throw err;
    });
    return json(200, { media });
  } catch (err) {
    if (path) rmSync(path, { force: true });
    if (!(err instanceof UnsupportedMediaError)) throw err;
    log.warn('upload rejected', { err: err.message });
    const big = err.message === 'too big';
    return json(big ? 413 : 415, {
      error: big ? 'That file is over 95 MB.' : 'That file type isn’t supported.',
    });
  }
}

/** Serve with byte ranges: iOS refuses to play video from a server without them. */
function serveFile(path: string, range: string | null): Response {
  const { size } = statSync(path);
  const r = parseRange(range, size);
  if (r === 'invalid')
    return new Response(null, { status: 416, headers: { 'content-range': `bytes */${size}` } });
  const { start, end } = r ?? { start: 0, end: size - 1 };
  return new Response(
    Readable.toWeb(createReadStream(path, { start, end })) as unknown as ReadableStream,
    {
      status: r ? 206 : 200,
      headers: {
        'content-type': contentTypeForName(path),
        'content-length': String(end - start + 1),
        'accept-ranges': 'bytes',
        'cache-control': 'private, max-age=31536000, immutable',
        'x-content-type-options': 'nosniff',
        ...(r ? { 'content-range': `bytes ${start}-${end}/${size}` } : {}),
      },
    },
  );
}
