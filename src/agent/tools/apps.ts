import type { Account } from '../../accounts/directory.js';
import {
  appUrl,
  createApp,
  getApp,
  listApps,
  removeApp,
  updateApp,
  type AppFields,
} from '../../apps/index.js';
import type { Db } from '../../db/client.js';
import type { AppRow } from '../../db/schema.js';
import { taskPerson } from '../../tasks/index.js';
import type { AppListInput, AppWriteInput } from './appSpecs.js';

const line = (a: AppRow) =>
  `[${a.id}] ${a.emoji} ${a.name}: ${a.url}${a.description ? ` · ${a.description}` : ''}`;

export async function execAppList(
  { db }: { db: Db },
  account: Account,
  input: AppListInput,
): Promise<string> {
  const person = taskPerson(account);
  if (input.id) {
    const app = await getApp(db, person.key, input.id);
    return app
      ? `${line(app)}\n\n${app.notes || '(no notes yet)'}`
      : `ERROR: no app ${input.id} on ${person.name}'s list.`;
  }
  return (await listApps(db, person.key)).map(line).join('\n') || '(no apps yet)';
}

export async function execAppWrite(
  { db }: { db: Db },
  account: Account,
  input: AppWriteInput,
): Promise<string> {
  const person = taskPerson(account);
  const { id, remove, url: address, ...text } = input;
  const missing = `ERROR: no app ${id} on ${person.name}'s list.`;
  if (remove) {
    if (!id) return 'ERROR: say which app to remove, by id.';
    const gone = await removeApp(db, person.key, id);
    return gone ? `Removed from the list: ${line(gone)}\nThe site itself is still up.` : missing;
  }
  const url = address === undefined ? undefined : appUrl(address);
  if (url === null) return 'ERROR: url must be one https address, with no password in it.';
  if (text.name !== undefined && !text.name.trim()) return 'ERROR: the name is empty.';
  const fields: AppFields = { ...text, url };

  const same = url && (await listApps(db, person.key)).find((a) => a.url === url && a.id !== id);
  if (same) return `NOT SAVED: that address is already ${line(same)}\nUpdate that one by its id.`;
  if (id) {
    const app = await updateApp(db, person.key, id, fields);
    return app ? `Updated: ${line(app)}` : missing;
  }
  if (!fields.name || !url) return 'ERROR: a new app needs a name and a url.';
  const app = await createApp(db, person.key, { ...fields, name: fields.name, url });
  return app ? `Added: ${line(app)}` : 'ERROR: that address was just added. See app_list.';
}
