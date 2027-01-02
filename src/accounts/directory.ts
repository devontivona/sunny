import type { SunnyConfig } from '../config/index.js';
import { normalize } from '../gateway/auth.js';

/**
 * Who may use Sunny, held in memory so the many synchronous lookups (sender checks, prompt
 * framing, tool gates) don't each need a query. The `accounts` tables are the record; `loadAccounts`
 * (./index.ts) fills this at startup and every writer refreshes it. Node-free, so workflow code can
 * import it.
 *
 * Every lookup returns null for someone unknown or deleted. None of them falls back to the owner.
 */

export type AccountRole = 'owner' | 'member';

/** Devon's account id. Kate's is her phone number; everyone else gets `acc_<hex>`. */
export const OWNER_ACCOUNT_ID = 'owner';

export interface Account {
  id: string;
  /** Null until they say what to call them. */
  name: string | null;
  role: AccountRole;
  timezone: string;
  /** Normalized, the main one first. */
  identities: string[];
}

/** Thrown when something would run without knowing whose it is. Callers refuse; nobody guesses. */
export class NoAccountError extends Error {
  constructor(what: string) {
    super(`no account for ${what}; refusing`);
    this.name = 'NoAccountError';
  }
}

export interface Family {
  id: string;
  name: string;
  memberIds: string[];
}

export class AccountDirectory {
  private byAccountId = new Map<string, Account>();
  private byIdentityKey = new Map<string, Account>();
  private familyList: Family[] = [];
  private reloading: Promise<unknown> = Promise.resolve();

  constructor(accounts: Account[] = [], families: Family[] = []) {
    this.replace(accounts, families);
  }

  /** Swap in a fresh copy. In place, so everyone holding this directory sees it. */
  replace(accounts: Account[], families: Family[]): void {
    this.byAccountId = new Map(accounts.map((a) => [a.id, a]));
    this.byIdentityKey = new Map(
      accounts.flatMap((a) => a.identities.map((id) => [normalize(id), a] as const)),
    );
    this.familyList = families;
  }

  /** Run one reload after any that is under way. Kept here because workflow steps are bundled with
   *  their own copy of every module, and this is the one thing they share. */
  inTurn<T>(reload: () => Promise<T>): Promise<T> {
    const next = this.reloading.then(reload, reload);
    this.reloading = next.catch(() => undefined);
    return next;
  }

  all(): Account[] {
    return [...this.byAccountId.values()];
  }

  byId(id: string | null | undefined): Account | null {
    return (id && this.byAccountId.get(id)) || null;
  }

  /** By phone number, email or Slack id. */
  byIdentity(identity: string): Account | null {
    return this.byIdentityKey.get(normalize(identity)) ?? null;
  }

  familiesOf(accountId: string): Family[] {
    return this.familyList.filter((f) => f.memberIds.includes(accountId));
  }

  family(id: string): Family | null {
    return this.familyList.find((f) => f.id === id) ?? null;
  }

  /** Everyone this person may message: themselves and the people in their families. */
  reachableFrom(accountId: string): Account[] {
    const self = this.byId(accountId);
    if (!self) return [];
    const ids = new Set([accountId, ...this.familiesOf(accountId).flatMap((f) => f.memberIds)]);
    return [...ids].flatMap((id) => this.byId(id) ?? []);
  }

  /**
   * Who `who` (a name, address or account id) means when `accountId` says it. Names are chosen by
   * their owners and can repeat, so only people this account can reach are considered and an
   * ambiguous name is nobody.
   */
  resolveFrom(accountId: string, who: string): Account | null {
    const wanted = who.trim();
    if (!wanted) return null;
    const people = this.reachableFrom(accountId);
    const exact = people.find(
      (a) => a.id === wanted || a.identities.some((id) => id === normalize(wanted)),
    );
    if (exact) return exact;
    const named = people.filter((a) => a.name?.toLowerCase() === wanted.toLowerCase());
    return named.length === 1 ? named[0]! : null;
  }
}

/** An account's directory name. Ids are `owner`, an E.164 number or `acc_<hex>`, so it is unique. */
export function accountSlug(accountId: string): string {
  const slug = accountId
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!slug) throw new NoAccountError(`'${accountId}'`);
  return slug;
}

/**
 * The config to hand anything that reads credentials or MCP servers. Owners share one set, in the
 * original directory. A member's points at a directory of their own, which
 * also limits what its servers may be (`isMemberHome`).
 */
export function configFor(config: SunnyConfig, account: Account): SunnyConfig {
  return account.role === 'owner'
    ? config
    : { ...config, runtimeDir: `${config.runtimeDir}/accounts/${accountSlug(account.id)}` };
}

/** What to call someone in a prompt when they haven't said yet. */
export function accountName(account: Pick<Account, 'name'>): string {
  return account.name ?? 'this person';
}

/** The people in config.json, in the shape the tables store. Kate keeps her number as her id. */
export function configOwners(config: SunnyConfig): Account[] {
  return [
    { id: OWNER_ACCOUNT_ID, ...config.owner },
    ...config.family.map((p) => ({ id: normalize(p.identities[0] ?? ''), ...p })),
  ]
    .filter((p) => p.identities.length > 0)
    .map((p) => ({
      id: p.id,
      name: p.name,
      role: 'owner' as const,
      timezone: config.timezone,
      identities: [...new Set(p.identities.map(normalize))],
    }));
}

export const HOME_FAMILY = { id: 'fam_home', name: 'Home' };

/** This config's directory. One that was never loaded from the database knows only config.json. */
export function accountsOf(config: SunnyConfig): AccountDirectory {
  if (!config.accounts) {
    const owners = configOwners(config);
    config.accounts = new AccountDirectory(
      owners,
      owners.length > 1 ? [{ ...HOME_FAMILY, memberIds: owners.map((o) => o.id) }] : [],
    );
  }
  return config.accounts;
}
