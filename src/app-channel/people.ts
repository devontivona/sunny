import { resolveRosterMember } from '../agent/audience.js';
import type { SunnyConfig } from '../config/index.js';
import { normalize } from '../gateway/auth.js';

/** Someone who may use the app: the owner or a family member. Each has a private conversation. */
export interface AppPerson {
  name: string;
  /** The phone number on the roster that sign-in was approved from. */
  identity: string;
  isOwner: boolean;
  threadId: string;
  /** What the transcript records. Family use their roster identity, so memory knows who they are. */
  senderId: string;
}

export const OWNER_THREAD = 'app:dm:owner';

/**
 * Resolve a roster identity, or the owner when it is null (phones paired before family could sign
 * in). Looked up on every request, so removing someone from the roster signs them out.
 */
export function appPerson(config: SunnyConfig, identity: string | null): AppPerson | null {
  const owner = config.owner.identities[0];
  const wanted = identity ?? owner;
  const member = wanted ? resolveRosterMember(wanted, config) : null;
  if (!wanted || !member) return null;
  const isOwner = config.owner.identities.some((id) => normalize(id) === normalize(wanted));
  const main = normalize(member.identity);
  return {
    name: member.name,
    identity: normalize(wanted),
    isOwner,
    // Encoded like a Sendblue DM, so `rosterMemberOfThread` can tell whose conversation it is.
    threadId: isOwner ? OWNER_THREAD : `app:dm:${Buffer.from(main).toString('base64url')}`,
    senderId: isOwner ? 'app-owner' : main,
  };
}

/** A typed phone number as E.164, or null. Ten digits are taken as a US or Canadian number. */
export function parsePhone(input: string): string | null {
  const digits = input.replace(/\D/g, '');
  if (input.trim().startsWith('+')) return /^\d{8,15}$/.test(digits) ? `+${digits}` : null;
  if (digits.length === 10) return `+1${digits}`;
  return digits.length === 11 && digits.startsWith('1') ? `+${digits}` : null;
}
