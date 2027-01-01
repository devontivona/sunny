import { resolveRosterMember, rosterMemberOfThread } from '../agent/audience.js';
import { appPerson, OWNER_THREAD } from '../app-channel/people.js';
import type { SunnyConfig } from '../config/index.js';

export interface SpendPerson {
  id: string;
  name: string;
}

/**
 * Whose account a run belongs to, or null if nobody on the roster. The only place spending looks
 * people up, so this is what to point at the accounts module.
 */
export function personForRun(
  config: SunnyConfig,
  run: { threadId?: string | null; person?: string | null },
): SpendPerson | null {
  const { threadId } = run;
  const owner = config.owner.identities[0] ?? '';
  let identity: string | undefined;
  if (run.person) identity = resolveRosterMember(run.person, config)?.identity;
  // Slack is the owner's DM only.
  else if (threadId === OWNER_THREAD || threadId?.startsWith('slack:')) identity = owner;
  else if (threadId) identity = rosterMemberOfThread(threadId, config)?.identity;
  const person = identity ? appPerson(config, identity) : null;
  return person && { id: person.isOwner ? 'owner' : person.identity, name: person.name };
}
