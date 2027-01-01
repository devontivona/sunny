import { and, eq, notExists, sql } from 'drizzle-orm';
import type { SunnyConfig } from '../config/index.js';
import type { Db } from '../db/client.js';
import { messages, subagentLinks, threadAccounts } from '../db/schema.js';
import { isGroupThreadId } from '../gateway/threadId.js';
import { accountsOf, OWNER_ACCOUNT_ID, type Account } from './directory.js';

/** An account's private conversation in the app. */
export function appThreadId(accountId: string): string {
  return accountId === OWNER_ACCOUNT_ID
    ? 'app:dm:owner'
    : `app:dm:${Buffer.from(accountId).toString('base64url')}`;
}

/**
 * Record whose conversation a thread is. A private chat belongs to the first account to claim it,
 * for good; returns false when it is someone else's.
 */
export async function claimThread(db: Db, threadId: string, accountId: string): Promise<boolean> {
  const shared = isGroupThreadId(threadId);
  await db.insert(threadAccounts).values({ threadId, accountId, shared }).onConflictDoNothing();
  const rows = await db
    .select({ id: threadAccounts.accountId })
    .from(threadAccounts)
    .where(and(eq(threadAccounts.threadId, threadId), eq(threadAccounts.accountId, accountId)));
  return rows.length > 0;
}

/** Everyone whose conversation this is: one account for a private chat, several for a group. */
export async function accountsOfThread(
  db: Db,
  config: SunnyConfig,
  threadId: string,
): Promise<Account[]> {
  const directory = accountsOf(config);
  let id = threadId;
  // A delegated run works for whoever the conversation above it belongs to.
  for (let hops = 0; id.startsWith('subagent:') && hops < 5; hops++) {
    const [link] = await db
      .select({ parent: subagentLinks.parentThreadId })
      .from(subagentLinks)
      .where(eq(subagentLinks.childThreadId, id));
    if (!link) return [];
    id = link.parent;
  }
  const claimed = async () =>
    db
      .select({ id: threadAccounts.accountId })
      .from(threadAccounts)
      .where(eq(threadAccounts.threadId, id));
  let rows = await claimed();
  if (rows.length === 0) {
    await adoptThread(db, config, id);
    rows = await claimed();
  }
  return rows.flatMap((r) => directory.byId(r.id) ?? []);
}

/** Whose private chat this is; null for a group, or when nobody can be established. */
export async function accountOfThread(
  db: Db,
  config: SunnyConfig,
  threadId: string,
): Promise<Account | null> {
  if (isGroupThreadId(threadId)) return null;
  const found = await accountsOfThread(db, config, threadId);
  return found.length === 1 ? found[0]! : null;
}

/**
 * Claim a conversation from before threads had accounts. Its id names the contact for iMessage and
 * the app; otherwise it belongs to the people the gateway had already let speak in it. A private
 * chat with more than one of those is left unclaimed, so nothing runs there.
 */
async function adoptThread(db: Db, config: SunnyConfig, threadId: string): Promise<void> {
  const directory = accountsOf(config);
  const group = isGroupThreadId(threadId);
  if (!group) {
    const named = directory
      .all()
      .find(
        (a) =>
          appThreadId(a.id) === threadId ||
          (threadId.startsWith('sendblue:') &&
            a.identities.some(
              (i) => Buffer.from(i).toString('base64url') === threadId.split(':')[2],
            )),
      );
    if (named) return void (await claimThread(db, threadId, named.id));
    // An app thread names its account, so one that names nobody is nobody's.
    if (threadId.startsWith('app:')) return;
  }
  const senders = await db
    .selectDistinct({ senderId: messages.senderId })
    .from(messages)
    .where(and(eq(messages.threadId, threadId), eq(messages.role, 'user')));
  const ids = new Set(senders.flatMap((s) => directory.byIdentity(s.senderId)?.id ?? []));
  if (!group && ids.size !== 1) return;
  for (const id of ids) await claimThread(db, threadId, id);
}

/** Startup: claim every older conversation, so history search finds it. */
export async function adoptThreads(db: Db, config: SunnyConfig): Promise<void> {
  const unclaimed = await db
    .selectDistinct({ threadId: messages.threadId })
    .from(messages)
    .where(
      notExists(
        db
          .select({ one: sql`1` })
          .from(threadAccounts)
          .where(eq(threadAccounts.threadId, messages.threadId)),
      ),
    );
  for (const { threadId } of unclaimed)
    if (!threadId.startsWith('subagent:')) await adoptThread(db, config, threadId);
}

/** The threads whose history this account may search. */
export function threadsOf(db: Db, accountId: string) {
  return db
    .select({ threadId: threadAccounts.threadId })
    .from(threadAccounts)
    .where(eq(threadAccounts.accountId, accountId));
}
