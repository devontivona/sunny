import { and, eq, gt, isNotNull } from 'drizzle-orm';
import { rosterMemberOfThread } from '../agent/audience.js';
import type { SunnyConfig } from '../config/index.js';
import type { Db } from '../db/client.js';
import { appDevices } from '../db/schema.js';
import type { Gateway } from '../gateway/types.js';
import { logger } from '../logger.js';
import { appPerson } from './people.js';

const log = logger('app:proactive');

/** An app nobody has opened for this long may have been deleted, so go back to texting. */
const ACTIVE_MS = 14 * 24 * 60 * 60_000;

/**
 * Where a message Sunny STARTS should go: the person's app conversation when they are signed in on
 * a phone that can be notified, else `threadId` unchanged. Only a one-to-one text thread is ever
 * redirected. Replies don't come through here; they stay in the conversation they answer.
 */
export async function proactiveThread(
  { config, db, gateway }: { config: SunnyConfig; db: Db; gateway: Gateway },
  threadId: string,
): Promise<string> {
  // Asked by channel, not `instanceof`: workflow steps are bundled with their own copy of the class.
  const { driverFor } = gateway as { driverFor?: (channel: string) => unknown };
  if (!threadId.startsWith('sendblue:') || !driverFor?.call(gateway, 'app')) return threadId;
  try {
    const member = rosterMemberOfThread(threadId, config);
    const person = member && appPerson(config, member.identity);
    if (!person) return threadId;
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
    const signedIn = phones.some(
      (d) => appPerson(config, d.identity)?.threadId === person.threadId,
    );
    return signedIn ? person.threadId : threadId;
  } catch (err) {
    log.warn('could not check for a signed-in app; texting instead', { err: String(err) });
    return threadId;
  }
}
