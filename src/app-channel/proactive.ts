import { and, eq, gt, isNotNull } from 'drizzle-orm';
import type { Account } from '../accounts/directory.js';
import { accountOfThread, appThreadId } from '../accounts/threads.js';
import type { SunnyConfig } from '../config/index.js';
import type { Db } from '../db/client.js';
import { appDevices } from '../db/schema.js';
import type { ConversationStore } from '../gateway/store.js';
import { sendblueDmThreadId } from '../gateway/threadId.js';
import type { Gateway } from '../gateway/types.js';
import { logger } from '../logger.js';
import { appPerson } from './people.js';

const log = logger('app:proactive');

/** An app nobody has opened for this long may have been deleted, so go back to texting. */
const ACTIVE_MS = 14 * 24 * 60 * 60_000;

interface Deps {
  config: SunnyConfig;
  db: Db;
  gateway: Gateway;
}

/** Whether they are signed in on a phone that can be notified. */
async function usesApp({ config, db, gateway }: Deps, account: Account): Promise<boolean> {
  // Asked by channel, not `instanceof`: workflow steps are bundled with their own copy of the class.
  const { driverFor } = gateway as { driverFor?: (channel: string) => unknown };
  if (!driverFor?.call(gateway, 'app')) return false;
  const phones = await db
    .select({ identity: appDevices.identity })
    .from(appDevices)
    .where(
      and(
        eq(appDevices.revoked, false),
        isNotNull(appDevices.pushToken),
        gt(appDevices.lastSeenAt, new Date(Date.now() - ACTIVE_MS)),
      ),
    );
  return phones.some((d) => appPerson(config, d.identity)?.accountId === account.id);
}

/**
 * Where a message Sunny STARTS should go: the person's app conversation when they are signed in on
 * a phone that can be notified, else `threadId` unchanged. Only a one-to-one text thread is ever
 * redirected. Replies don't come through here; they stay in the conversation they answer.
 */
export async function proactiveThread(deps: Deps, threadId: string): Promise<string> {
  if (!threadId.startsWith('sendblue:')) return threadId;
  try {
    const account = await accountOfThread(deps.db, deps.config, threadId);
    return account && (await usesApp(deps, account)) ? appThreadId(account.id) : threadId;
  } catch (err) {
    log.warn('could not check for a signed-in app; texting instead', { err: String(err) });
    return threadId;
  }
}

/**
 * The conversation that is this account's own, for anything Sunny starts. Owners who don't use the
 * app are texted; a member only has the app.
 */
export async function homeThread(
  deps: Deps & { store: ConversationStore },
  account: Account,
): Promise<string> {
  const app = appThreadId(account.id);
  const phone = account.identities.find((i) => i.startsWith('+') || i.includes('@'));
  if (account.role !== 'owner' || !phone || (await usesApp(deps, account).catch(() => false)))
    return app;
  const from = process.env.SENDBLUE_FROM_NUMBER;
  return (
    (await deps.store.findDmThreadForSender(phone)) ??
    (from ? sendblueDmThreadId(from, phone) : app)
  );
}
