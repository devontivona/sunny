import { eq } from 'drizzle-orm';
import type { SunnyConfig } from '../config/index.js';
import type { Db } from '../db/client.js';
import { schedules, threadAccounts } from '../db/schema.js';
import { isGroupThreadId } from '../gateway/threadId.js';
import { accountsOf, NoAccountError, type Account } from './directory.js';
import { accountsOfThread } from './threads.js';

/**
 * Whose data a run may touch. Everything that reads or writes something private takes one of these,
 * so a run with no account has nothing to ask with.
 */
export type Scope =
  | { kind: 'account'; account: Account }
  /** A group chat of owners. It reaches that chat and what owners share, and nothing private. */
  | { kind: 'group'; threadId: string; accountIds?: string[] };

/** How a durable run names its account: plain data, looked up again in every step that needs it. */
export interface RunRef {
  /** Absent only on runs started before accounts existed; the other two then say whose it is. */
  accountId?: string;
  threadId?: string;
  scheduleId?: string;
}

interface Deps {
  db: Db;
  config: SunnyConfig;
  fileSchedules?: { get(id: string): { accountId: string | null } | undefined };
}

/** Throws `NoAccountError` rather than guess. */
export async function scopeOf(rt: Deps, ref: RunRef | undefined): Promise<Scope> {
  const directory = accountsOf(rt.config);
  if (ref?.accountId) {
    const account = directory.byId(ref.accountId);
    if (!account) throw new NoAccountError(`account ${ref.accountId}`);
    return { kind: 'account', account };
  }
  if (ref?.threadId) {
    const people = await accountsOfThread(rt.db, rt.config, ref.threadId);
    if (!isGroupThreadId(ref.threadId)) {
      if (people.length !== 1) throw new NoAccountError(`conversation ${ref.threadId}`);
      return { kind: 'account', account: people[0]! };
    }
    // Everyone in it must still be an owner, including anyone whose account is gone.
    const all = await rt.db
      .select({ id: threadAccounts.accountId })
      .from(threadAccounts)
      .where(eq(threadAccounts.threadId, ref.threadId));
    if (all.length === 0 || all.some((r) => directory.byId(r.id)?.role !== 'owner'))
      throw new NoAccountError(`group ${ref.threadId}`);
    return { kind: 'group', threadId: ref.threadId, accountIds: all.map((r) => r.id) };
  }
  if (ref?.scheduleId) {
    const file = rt.fileSchedules?.get(ref.scheduleId);
    const [row] = file
      ? [file]
      : await rt.db
          .select({ accountId: schedules.accountId })
          .from(schedules)
          .where(eq(schedules.id, ref.scheduleId));
    const account = directory.byId(row?.accountId);
    if (account) return { kind: 'account', account };
    throw new NoAccountError(`schedule ${ref.scheduleId}`);
  }
  throw new NoAccountError('a run that names nobody');
}

/** The one account a run acts for. A group has none. */
export async function accountOf(rt: Deps, ref: RunRef | undefined): Promise<Account> {
  const scope = await scopeOf(rt, ref);
  if (scope.kind === 'group') throw new NoAccountError('a group chat');
  return scope.account;
}
