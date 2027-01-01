import { accountsOf, OWNER_ACCOUNT_ID, type Account } from '../accounts/directory.js';
import { accountOfThread } from '../accounts/threads.js';
import type { SunnyConfig } from '../config/index.js';
import type { Db } from '../db/client.js';

export interface SpendPerson {
  id: string;
  name: string;
}

/** Whose spending it was, once their account is gone. No name can look like this. */
export const ERASED_PERSON = '(erased)';

export function spendPerson({ id, name, identities }: Account): SpendPerson {
  const digits = identities[0]?.replace(/\D/g, '').slice(-2);
  return { id, name: name ?? (digits ? `New person ending ${digits}` : 'New person') };
}

/** Whose account a run belongs to, or null if no current one. `person` is an account id, or a name
 *  as the host's schedules write it. */
export async function personForRun(
  db: Db,
  config: SunnyConfig,
  run: { threadId?: string | null; person?: string | null },
): Promise<SpendPerson | null> {
  if (run.person === ERASED_PERSON) return null;
  const directory = accountsOf(config);
  const account = run.person
    ? (directory.byId(run.person) ?? directory.resolveFrom(OWNER_ACCOUNT_ID, run.person))
    : run.threadId
      ? await accountOfThread(db, config, run.threadId)
      : null;
  return account && spendPerson(account);
}
