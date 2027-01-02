import { existsSync, readdirSync } from 'node:fs';
import type { Account } from '../accounts/directory.js';
import { loadCore, memoryPaths, readTopic } from '../memory/index.js';
import type { Runtime } from '../runtime.js';
import { describeSchedule } from '../scheduler/describe.js';
import { listSchedules } from '../scheduler/index.js';
import { connectionsFor } from './connections.js';

/**
 * What the app shows about Sunny itself, to look at only; changing any of it is done by asking Sunny.
 * Null for a route that isn't one of these. Everything is the one account's.
 */
export async function aboutRoute(
  route: string,
  rt: Pick<Runtime, 'db' | 'config' | 'fileSchedules'>,
  account: Account,
): Promise<Response | object | null> {
  if (route === 'GET connections') return { connections: connectionsFor(rt.config, account) };
  if (route === 'GET schedules') return { schedules: await schedulesFor(rt, account) };

  // Without what owners share, which is about running this host and not about them.
  const paths = { ...memoryPaths(rt.config, { kind: 'account', account }), shared: null };
  if (route === 'GET memory') {
    const core = loadCore(paths);
    return {
      about: core.user ?? '',
      acting: core.sunny,
      /** Whether `acting` is for every owner, or this person alone. */
      actingShared: account.role === 'owner',
      topics: topicsIn(paths.topicsDir, core.index),
    };
  }
  const [, topic] = /^GET memory\/topics\/([a-z0-9-]{1,100})$/.exec(route) ?? [];
  if (!topic) return null;
  const text = readTopic(paths, topic);
  return text === null
    ? Response.json({ error: 'Sunny no longer has that.' }, { status: 404 })
    : { text };
}

/** By name, each with what INDEX says it is about. */
function topicsIn(dir: string, index: string): { name: string; summary: string }[] {
  const about = new Map(
    index.split('\n').flatMap((line) => {
      const [, name, summary] =
        /^\s*[-*]\s+\**(?:topic:)?([a-z0-9-]+)\**\s*(?:—|–|-|:)\s*(.+)$/i.exec(line) ?? [];
      return name ? [[name.toLowerCase(), summary!.trim()] as const] : [];
    }),
  );
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith('.md'))
    .map((f) => f.slice(0, -3))
    .sort()
    .map((name) => ({ name, summary: about.get(name) ?? '' }));
}

/** What Sunny set up for them, soonest first. Not Sunny's own upkeep, which comes with every account. */
async function schedulesFor(
  { db, fileSchedules }: Pick<Runtime, 'db' | 'fileSchedules'>,
  account: Account,
) {
  const standing = fileSchedules.list(account.id).filter((s) => s.fileClass === 'standing');
  return [...standing, ...(await listSchedules(db, account.id))]
    .map((s) => ({
      id: s.id,
      name: s.label,
      prompt: s.prompt,
      /** In words, in their time zone. Null for something that happens once. */
      repeats: describeSchedule(s.kind, s.spec),
      nextRunAt: s.nextRunAt?.toISOString() ?? null,
    }))
    .sort((a, b) => (a.nextRunAt ?? '9').localeCompare(b.nextRunAt ?? '9'));
}
