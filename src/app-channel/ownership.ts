import { randomUUID } from 'node:crypto';
import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { and, eq, sql } from 'drizzle-orm';
import type { Account } from '../accounts/directory.js';
import { scopeOf, type RunRef } from '../accounts/scope.js';
import { appThreadId } from '../accounts/threads.js';
import { pathNamer } from '../agent/tools/memory.js';
import { BoxesError, createBoxesClient, type BoxesClient } from '../boxes/client.js';
import type { SunnyConfig } from '../config/index.js';
import type { Db } from '../db/client.js';
import { appMedia, appMessages } from '../db/schema.js';
import { isHttpUrl } from '../gateway/media.js';
import { appMediaPath, photoForWeb } from './media.js';

/** Whose upload this is. What Sunny sends is theirs by being in their conversation. */
export async function recordMedia(db: Db, accountId: string, id: string): Promise<void> {
  await db.insert(appMedia).values({ id, accountId }).onConflictDoNothing();
}

/** A member's share of the disk, in photos, videos and voice memos. Owners own the disk. */
const MEMBER_MEDIA_BYTES = 5 * 1024 ** 3;

/** Why this account can't store another file, or null if it can. */
export async function noRoomFor(
  db: Db,
  config: SunnyConfig,
  account: Account,
): Promise<string | null> {
  if (account.role === 'owner') return null;
  const uploaded = await db
    .select({ id: appMedia.id })
    .from(appMedia)
    .where(eq(appMedia.accountId, account.id));
  const shown = await db
    .select({ id: sql<string>`jsonb_array_elements(${appMessages.media})->>'id'` })
    .from(appMessages)
    .where(eq(appMessages.threadId, appThreadId(account.id)));
  let bytes = 0;
  for (const id of new Set([...uploaded, ...shown].map((m) => m.id))) {
    const path = appMediaPath(config.runtimeDir, id);
    if (path) bytes += statSync(path).size;
  }
  return bytes < MEMBER_MEDIA_BYTES
    ? null
    : 'There’s no room left for your photos and videos on Sunny.';
}

/**
 * The file's path, if it is this account's: they uploaded it, or it is in their conversation (which
 * covers files from before uploads were recorded). Null for anyone else's, like one that is gone.
 */
export async function ownMediaPath(
  db: Db,
  config: SunnyConfig,
  accountId: string,
  id: string,
): Promise<string | null> {
  const path = appMediaPath(config.runtimeDir, id);
  if (!path) return null;
  const [recorded] = await db
    .select({ id: appMedia.id })
    .from(appMedia)
    .where(and(eq(appMedia.id, id), eq(appMedia.accountId, accountId)));
  if (recorded) return path;
  const [shown] = await db
    .select({ id: appMessages.id })
    .from(appMessages)
    .where(
      and(
        eq(appMessages.threadId, appThreadId(accountId)),
        sql`${appMessages.media} @> ${JSON.stringify([{ id }])}::jsonb`,
      ),
    )
    .limit(1);
  return shown ? path : null;
}

const MEDIA_REF = /^(?:media:)?([a-f0-9]{32}\.[a-z0-9]{1,8})$/;

/** What a file is called where host paths aren't shown. `send_image` takes it back. */
export function mediaName(path: string): string {
  return `media:${path.split('/').pop()}`;
}

/** How files are named to a conversation: with host paths only for owners. */
export async function fileNamer(
  deps: { db: Db; config: SunnyConfig },
  ref: RunRef,
): Promise<(path: string) => string> {
  const scope = await scopeOf(deps, ref).catch(() => null);
  return scope ? pathNamer(deps.config, scope) : mediaName;
}

/**
 * What a run asked to send, as something safe to open. An owner's run can already read this host, so
 * it may name any path. Anyone else's gets its own media, an image in its own sandbox, or a URL. Every
 * URL is fetched through `fetchPublic` (see `importOutbound`), whoever chose it.
 */
export async function sendableMedia(
  db: Db,
  config: SunnyConfig,
  account: Account | 'owners',
  pathOrUrl: string,
): Promise<string> {
  const id = MEDIA_REF.exec(pathOrUrl.trim())?.[1];
  if (id && account !== 'owners') {
    const own = await ownMediaPath(db, config, account.id, id);
    if (own) return own;
  }
  if (account === 'owners' || account.role === 'owner' || isHttpUrl(pathOrUrl)) return pathOrUrl;
  if (/^(?:\/|~\/)/.test(pathOrUrl)) return fromWorkshop(db, config, account, pathOrUrl);
  throw new Error('that is not one of their photos or videos, or a public link');
}

/** A copy of an image in a member's sandbox. The path is only ever looked up in there. */
async function fromWorkshop(
  db: Db,
  config: SunnyConfig,
  account: Account,
  path: string,
): Promise<string> {
  const full = await noRoomFor(db, config, account);
  if (full) throw new Error(full);
  const image = await createBoxesClient(config.runtimeDir).readImage({ account: account.id, path });
  const dir = join(config.runtimeDir, 'scratch', 'from-workshops'); // cleared out by age
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const copy = join(
    dir,
    `${randomUUID()}.${image.mediaType.replace(/^image\//, '').replace(/\W/g, '')}`,
  );
  writeFileSync(copy, Buffer.from(image.base64, 'base64'), { mode: 0o600 });
  return copy;
}

/** Put photos from a member's chat in their sandbox, for something they're making. Only their own. */
export async function photosToWorkshop(
  deps: { db: Db; config: SunnyConfig; boxes: BoxesClient },
  account: Account,
  { photos, dir }: { photos: string[]; dir: string },
): Promise<string> {
  const { db, config, boxes } = deps;
  const lines: string[] = [];
  for (const name of photos) {
    const id = MEDIA_REF.exec(name.trim())?.[1];
    const own = id ? await ownMediaPath(db, config, account.id, id) : null;
    const photo = own && (await photoForWeb(own));
    if (!id || !own)
      lines.push(
        `${name}: NOT COPIED, no photo in this chat has that name. Use the media:… name just before it.`,
      );
    else if (!photo)
      lines.push(`${name}: NOT COPIED, it isn't a photo that can be used on a page.`);
    else {
      const path = `${dir.replace(/\/+$/, '')}/${id.slice(0, 12)}.${photo.ext}`;
      try {
        const saved = await boxes.putFile({
          account: account.id,
          path,
          base64: photo.bytes.toString('base64'),
        });
        lines.push(`${name}: copied to ${saved.path} (${Math.ceil(photo.bytes.length / 1024)} KB)`);
      } catch (err) {
        if (!(err instanceof BoxesError)) throw err;
        lines.push(`${name}: NOT COPIED. ${err.message}`);
      }
    }
  }
  return lines.join('\n');
}
