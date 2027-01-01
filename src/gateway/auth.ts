import { accountsOf, type AccountRole } from '../accounts/directory.js';
import type { SunnyConfig } from '../config/index.js';

/** What a sender is to Sunny. `null` = a stranger. */
export type Role = AccountRole | null;

export interface AuthResult {
  /** Whether the agent may act on this message at all. */
  authorized: boolean;
  /** The sender's role (`null` = no account). */
  role: Role;
  /** Everyone whose conversation this is: the sender, or every participant of a group. */
  accountIds: string[];
}

/**
 * Who may speak to Sunny over iMessage and Slack (messaging-gateway D-MG6). Owners only: everyone
 * else uses the app, which signs people in itself. A group is answered only when every participant
 * is an owner, and a roster that can't be determined fails CLOSED.
 */
export class Authorizer {
  constructor(private readonly config: SunnyConfig) {}

  resolveRole(senderId: string): Role {
    return accountsOf(this.config).byIdentity(senderId)?.role ?? null;
  }

  authorize(senderId: string, isGroup: boolean, participantIds?: string[]): AuthResult {
    const directory = accountsOf(this.config);
    const sender = directory.byIdentity(senderId);
    const refused: AuthResult = { authorized: false, role: sender?.role ?? null, accountIds: [] };
    if (sender?.role !== 'owner') return refused;
    if (!isGroup) return { authorized: true, role: 'owner', accountIds: [sender.id] };
    if (!this.config.allowGroups || participantIds === undefined) return refused;
    const people = [senderId, ...participantIds].map((id) => directory.byIdentity(id));
    if (!people.every((p) => p?.role === 'owner')) return refused;
    return {
      authorized: true,
      role: 'owner',
      accountIds: [...new Set(people.map((p) => p!.id))],
    };
  }
}

/** Loosely normalize identities so `+1 (555) 123-4567` and `+15551234567` match. */
export function normalize(identity: string): string {
  const trimmed = identity.trim().toLowerCase();
  // Phone numbers: strip everything but digits and a leading +. Only strings that
  // LOOK like phone numbers (digits + phone punctuation, nothing else) take this
  // branch — platform ids that merely CONTAIN digits (Slack's `U0123ABC`) must
  // pass through verbatim, or `U0123ABC` would collapse to `+0123` and every
  // Slack identity would collide (add-slack-channel).
  if (/[0-9]/.test(trimmed) && /^[+0-9().\-\s]+$/.test(trimmed)) {
    const digits = trimmed.replace(/[^0-9+]/g, '');
    return digits.startsWith('+') ? digits : `+${digits}`;
  }
  return trimmed;
}
