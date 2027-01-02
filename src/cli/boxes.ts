import type { BoxesClient, BoxesStatus } from '../boxes/client.js';
import { size } from '../boxes/report.js';

/** `boxes ...`: an owner's view of friends' sandboxes, and the means to stop or remove any of them. */

export const BOXES_USAGE = `usage: npm run cli -- boxes <command>

  status                 every workshop and app: whose, awake or asleep, disk used, limits hit
  stop <app|person>      put an app or someone's workshop to sleep. It wakes when next used
  take-down <app>        remove an app for good. Its name stays held for 30 days
  delete <person>        delete someone's workshop and all its files. Their apps stay up
  backup                 back everything up now (it also happens every night)
  restore <app|person>   put the newest backup back

An app is its name (the first part of its address). A person is a name or an account id.
`;

export interface Person {
  id: string;
  name: string;
}

export class BoxesUsageError extends Error {}

function find(status: BoxesStatus, people: readonly Person[], what: string | undefined) {
  if (!what) throw new BoxesUsageError(BOXES_USAGE);
  const app = status.apps.find((a) => a.name === what || a.id === what);
  const accounts = status.workshops.map((w) => w.account);
  const ids = accounts.filter(
    (id) =>
      id === what || people.some((p) => p.id === id && p.name.toLowerCase() === what.toLowerCase()),
  );
  if (ids.length + (app ? 1 : 0) > 1) {
    throw new BoxesUsageError(`"${what}" could be more than one thing. Use the id from status.`);
  }
  return { app, account: ids[0] };
}

export async function runBoxes(
  client: BoxesClient,
  people: readonly Person[],
  [command, what]: readonly string[],
): Promise<string> {
  const nameOf = (id: string) => {
    const name = people.find((p) => p.id === id)?.name;
    return name && name !== id ? `${name} (${id})` : id;
  };
  if (command === 'backup') {
    const { saved, failed } = await client.backup({});
    return `Saved ${saved}.${failed.length > 0 ? ` Failed: ${failed.join(', ')}.` : ''}`;
  }
  if (!['status', 'stop', 'take-down', 'delete', 'restore'].includes(command ?? '')) {
    throw new BoxesUsageError(BOXES_USAGE);
  }
  const status = await client.status({});
  if (command === 'status') {
    const row = (x: { awake: boolean; diskBytes: number; lastUsedAt: string | null }) =>
      `${x.awake ? 'awake ' : 'asleep'}  ${size(x.diskBytes).padStart(8)}  used ${x.lastUsedAt?.slice(0, 16).replace('T', ' ') ?? 'never'}`;
    return [
      status.problem ? `NOT WORKING: ${status.problem}\n` : '',
      `Workshops (${status.workshops.length})`,
      ...status.workshops.map((w) => `  ${row(w)}  ${nameOf(w.account)}`),
      `Apps (${status.apps.length})`,
      ...status.apps.map((a) => `  ${row(a)}  ${a.url}  ${nameOf(a.account)}`),
      `Disk: ${size(status.diskBytes)}. Last backup: ${status.lastBackupAt ?? 'never'}.`,
      ...status.limits.map(
        (l) => `Limit hit: ${l.what}, ${l.times}x${l.account ? `, ${nameOf(l.account)}` : ''}`,
      ),
    ]
      .filter(Boolean)
      .join('\n');
  }

  const { app, account } = find(status, people, what);
  if (command === 'take-down') {
    if (!app) throw new BoxesUsageError(`There is no app called "${what}".`);
    await client.takeDown({ account: app.account, appId: app.id });
    return `Took down ${app.url}.`;
  }
  if (command === 'delete') {
    if (!account) throw new BoxesUsageError(`"${what}" has no workshop.`);
    await client.destroyWorkshop({ account });
    return `Deleted the workshop of ${nameOf(account)}.`;
  }
  const target = app ? { account: app.account, appId: app.id } : account ? { account } : null;
  if (!target) throw new BoxesUsageError(`There is no app or workshop for "${what}".`);
  const label = app ? app.url : `the workshop of ${nameOf(target.account)}`;
  if (command === 'stop') {
    await client.stop(target);
    return `Stopped ${label}.`;
  }
  const { from } = await client.restore(target);
  return `Restored ${label} from ${from}.`;
}
