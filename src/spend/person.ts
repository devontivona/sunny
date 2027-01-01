import { accountName, accountsOf, OWNER_ACCOUNT_ID } from '../accounts/directory.js';
import { accountOfThread } from '../accounts/threads.js';
import type { SunnyConfig } from '../config/index.js';
import type { Db } from '../db/client.js';

export interface SpendPerson {
  id: string;
  name: string;
}

/** Whose account a run belongs to, or null if nobody's. Remembers, since one report asks for the
 *  same few people thousands of times. */
export function personLookup(db: Db, config: SunnyConfig) {
  const known = new Map<string, Promise<SpendPerson | null>>();
  return (run: {
    threadId?: string | null;
    person?: string | null;
  }): Promise<SpendPerson | null> => {
    const key = run.person ? `person:${run.person}` : `thread:${run.threadId}`;
    const found = known.get(key) ?? find(run);
    known.set(key, found);
    return found;
  };

  async function find(run: { threadId?: string | null; person?: string | null }) {
    const people = accountsOf(config);
    const account = run.person
      ? // An account id; a name on calls from before runs carried one.
        (people.byId(run.person) ?? people.resolveFrom(OWNER_ACCOUNT_ID, run.person))
      : run.threadId
        ? await accountOfThread(db, config, run.threadId)
        : null;
    return account && { id: account.id, name: accountName(account) };
  }
}
