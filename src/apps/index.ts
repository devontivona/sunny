import { randomBytes } from 'node:crypto';
import { and, asc, eq, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { apps, type AppRow } from '../db/schema.js';
import { sanitizePgText } from '../gateway/sanitize.js';

/**
 * The websites a person and Sunny have built together, wherever they're hosted: the app's Apps tab,
 * and where Sunny looks up how to work on one. One list per person, keyed as tasks are
 * (`taskPerson`).
 */

export interface AppFields {
  name?: string;
  description?: string;
  url?: string;
  emoji?: string;
  notes?: string;
}

/** What only publishing may set. */
interface Hosted {
  boxId?: string;
}

const LIMITS = { name: 60, description: 200, url: 2000, emoji: 16, notes: 10_000 };

function values(f: AppFields): AppFields {
  const out: AppFields = {};
  for (const key of Object.keys(LIMITS) as (keyof typeof LIMITS)[]) {
    const text = f[key];
    if (text !== undefined) out[key] = sanitizePgText(text).trim().slice(0, LIMITS[key]);
  }
  return out;
}

/** One spelling per address, so the same site can't be listed twice. Null if it isn't https. */
export function appUrl(text: string): string | null {
  try {
    const url = new URL(text.trim());
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

export function listApps(db: Db, person: string): Promise<AppRow[]> {
  return db
    .select()
    .from(apps)
    .where(eq(apps.person, person))
    .orderBy(sql`lower(${apps.name})`, asc(apps.id));
}

export async function getApp(db: Db, person: string, id: string): Promise<AppRow | null> {
  const [row] = await db
    .select()
    .from(apps)
    .where(and(eq(apps.id, id), eq(apps.person, person)));
  return row ?? null;
}

/** Null when the address is already on their list. */
export async function createApp(
  db: Db,
  person: string,
  fields: AppFields & Hosted & { name: string; url: string },
): Promise<AppRow | null> {
  const id = randomBytes(4).toString('hex');
  const [row] = await db
    .insert(apps)
    .values({ ...fields, ...values(fields), id, person })
    .onConflictDoNothing()
    .returning();
  return row ?? null;
}

export async function updateApp(
  db: Db,
  person: string,
  id: string,
  { boxId, ...fields }: AppFields & Hosted,
): Promise<AppRow | null> {
  const [row] = await db
    .update(apps)
    .set({ ...values(fields), ...(boxId ? { boxId } : {}), updatedAt: new Date() })
    .where(and(eq(apps.id, id), eq(apps.person, person)))
    .returning();
  return row ?? null;
}

export async function removeApp(db: Db, person: string, id: string): Promise<AppRow | null> {
  const [row] = await db
    .delete(apps)
    .where(and(eq(apps.id, id), eq(apps.person, person)))
    .returning();
  return row ?? null;
}
