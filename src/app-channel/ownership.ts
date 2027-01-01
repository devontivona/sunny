import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { and, eq, sql } from 'drizzle-orm';
import type { Account } from '../accounts/directory.js';
import { appThreadId } from '../accounts/threads.js';
import type { SunnyConfig } from '../config/index.js';
import type { Db } from '../db/client.js';
import { appMedia, appMessages } from '../db/schema.js';
import { isHttpUrl } from '../gateway/media.js';
import { fetchPublic } from '../net/publicFetch.js';
import { appMediaDir, appMediaPath, MAX_UPLOAD_BYTES } from './media.js';

/** Whose upload this is. What Sunny sends is theirs by being in their conversation. */
export async function recordMedia(db: Db, accountId: string, id: string): Promise<void> {
  await db.insert(appMedia).values({ id, accountId }).onConflictDoNothing();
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

/**
 * The file a run asked to send, as something safe to open. An owner's run can already read this
 * host, so it may name any path or URL. Anyone else's gets its own media or a public address, which
 * is downloaded here so that nothing later opens a URL they chose. Delete it once sent.
 */
export async function sendableMedia(
  db: Db,
  config: SunnyConfig,
  account: Account | 'owners',
  pathOrUrl: string,
  fetcher: typeof fetchPublic = fetchPublic,
): Promise<{ path: string; temporary?: true }> {
  const id = MEDIA_REF.exec(pathOrUrl.trim())?.[1];
  const accountId = account === 'owners' ? null : account.id;
  const own = id && accountId ? await ownMediaPath(db, config, accountId, id) : null;
  if (own) return { path: own };
  if (account === 'owners' || account.role === 'owner') return { path: pathOrUrl };
  if (!isHttpUrl(pathOrUrl))
    throw new Error('that is not one of their photos or videos, or a public link');
  const res = await fetcher(pathOrUrl, { maxBytes: MAX_UPLOAD_BYTES, timeoutMs: 60_000 });
  if (res.status < 200 || res.status > 299)
    throw new Error(`could not download it (HTTP ${res.status})`);
  // The name keeps its extension: that is how a local file's type is told.
  const type = /^(?:image|video)\/([a-z0-9]+)/i.exec(res.contentType)?.[1]?.toLowerCase();
  const ext = type === 'quicktime' ? 'mov' : type === 'jpeg' ? 'jpg' : type;
  if (!ext) throw new Error('that link is not an image or a video');
  const path = join(appMediaDir(config.runtimeDir), `${randomBytes(16).toString('hex')}.dl.${ext}`);
  writeFileSync(path, res.body);
  return { path, temporary: true };
}
