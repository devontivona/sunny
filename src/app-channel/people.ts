import { accountName, accountsOf, OWNER_ACCOUNT_ID, type Account } from '../accounts/directory.js';
import { appThreadId } from '../accounts/threads.js';
import type { SunnyConfig } from '../config/index.js';

/** Someone who may use the app. Each has a private conversation. */
export interface AppPerson {
  accountId: string;
  name: string;
  role: Account['role'];
  threadId: string;
  /** What the transcript records as the sender. */
  senderId: string;
}

export const OWNER_THREAD = 'app:dm:owner';

export function appPersonOf(account: Account): AppPerson {
  const isDevon = account.id === OWNER_ACCOUNT_ID;
  return {
    accountId: account.id,
    name: accountName(account),
    role: account.role,
    threadId: appThreadId(account.id),
    senderId: isDevon ? 'app-owner' : account.id,
  };
}

/**
 * Whose phone this is. `identity` is what the device row stores: an account id or a phone
 * number. One that stores neither is nobody's. Looked up on every request, so an account that is
 * removed is signed out.
 */
export function appPerson(config: SunnyConfig, identity: string | null): AppPerson | null {
  const directory = accountsOf(config);
  const account = identity && (directory.byId(identity) ?? directory.byIdentity(identity));
  return account ? appPersonOf(account) : null;
}

/** A typed phone number as E.164, or null. Ten digits are taken as a US or Canadian number. */
export function parsePhone(input: string): string | null {
  const digits = input.replace(/\D/g, '');
  if (input.trim().startsWith('+')) return /^\d{8,15}$/.test(digits) ? `+${digits}` : null;
  if (digits.length === 10) return `+1${digits}`;
  return digits.length === 11 && digits.startsWith('1') ? `+${digits}` : null;
}
