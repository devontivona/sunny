import { randomBytes } from 'node:crypto';
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { SunnyConfig } from '../config/index.js';
import type { Db } from '../db/client.js';
import {
  accountIdentities,
  accounts,
  families,
  familyMembers,
  threadAccounts,
} from '../db/schema.js';
import { normalize } from '../gateway/auth.js';
import { logger } from '../logger.js';
import { cleanName } from '../untrusted.js';
import {
  accountsOf,
  configOwners,
  HOME_FAMILY,
  NoAccountError,
  OWNER_ACCOUNT_ID,
  type Account,
  type AccountDirectory,
  type AccountRole,
} from './directory.js';
import { appThreadId } from './threads.js';

export * from './directory.js';
export * from './scope.js';
export * from './threads.js';

const log = logger('accounts');

/**
 * Bring the tables in line with config.json, then load them. Config decides who the owners are: a
 * person listed there is an owner (even if they signed up as a member first), and an owner no longer
 * listed loses access until they are listed again. Members are never touched.
 */
export async function initAccounts(db: Db, config: SunnyConfig): Promise<AccountDirectory> {
  await db.transaction(async (tx) => {
    const listed: string[] = [];
    for (const person of configOwners(config)) {
      const [known] = await tx
        .select({ id: accountIdentities.accountId })
        .from(accountIdentities)
        .where(inArray(accountIdentities.identity, person.identities))
        .limit(1);
      const id = person.id === OWNER_ACCOUNT_ID ? OWNER_ACCOUNT_ID : (known?.id ?? person.id);
      const fields = { name: person.name, role: 'owner', deletedAt: null };
      await tx
        .insert(accounts)
        // Owners were here before the welcome existed.
        .values({ id, timezone: person.timezone, welcomedAt: new Date(), ...fields })
        .onConflictDoUpdate({
          target: accounts.id,
          set: { ...fields, welcomedAt: sql`coalesce(${accounts.welcomedAt}, now())` },
        });
      for (const identity of person.identities) {
        await tx
          .insert(accountIdentities)
          .values({ identity, accountId: id })
          .onConflictDoUpdate({ target: accountIdentities.identity, set: { accountId: id } });
      }
      await tx
        .delete(accountIdentities)
        .where(
          and(
            eq(accountIdentities.accountId, id),
            sql`${accountIdentities.identity} <> all(${sql.param(person.identities)}::text[])`,
          ),
        );
      await tx
        .insert(threadAccounts)
        .values({ threadId: appThreadId(id), accountId: id })
        .onConflictDoNothing();
      listed.push(id);
    }
    await tx
      .update(accounts)
      .set({ deletedAt: new Date() })
      .where(
        and(
          eq(accounts.role, 'owner'),
          isNull(accounts.deletedAt),
          listed.length ? sql`${accounts.id} <> all(${sql.param(listed)}::text[])` : sql`true`,
        ),
      );
    // Once only: after that the family is theirs to rename or leave.
    if (listed.length > 1) {
      const [created] = await tx
        .insert(families)
        .values({ ...HOME_FAMILY, createdBy: listed[0]! })
        .onConflictDoNothing()
        .returning({ id: families.id });
      if (created)
        await tx
          .insert(familyMembers)
          .values(listed.map((accountId) => ({ familyId: created.id, accountId })));
    }
  });
  return refreshAccounts(db, config);
}

/**
 * Reload the in-memory directory. Call after any write to the accounts or families tables. One at a
 * time, so a reload that started before someone left a family can't finish after theirs and let
 * them back in.
 */
export function refreshAccounts(db: Db, config: SunnyConfig): Promise<AccountDirectory> {
  return accountsOf(config).inTurn(() => reload(db, config));
}

async function reload(db: Db, config: SunnyConfig): Promise<AccountDirectory> {
  const people = await db
    .select()
    .from(accounts)
    .where(isNull(accounts.deletedAt))
    .orderBy(asc(accounts.createdAt));
  const identities = await db.select().from(accountIdentities);
  const groups = await db.select().from(families).orderBy(asc(families.createdAt));
  const members = await db.select().from(familyMembers).orderBy(asc(familyMembers.joinedAt));

  // The address config lists first is the one proactive texts go to.
  const order = [config.owner, ...config.family].flatMap((p) => p.identities.map(normalize));
  const rank = (identity: string) => (order.indexOf(identity) + 1 || Infinity) as number;
  const directory = accountsOf(config);
  directory.replace(
    people.map((a) => ({
      id: a.id,
      name: cleanName(a.name ?? '') || null,
      role: a.role === 'owner' ? 'owner' : 'member',
      timezone: a.timezone,
      identities: identities
        .filter((i) => i.accountId === a.id)
        .map((i) => i.identity)
        .sort((x, y) => (rank(x) === rank(y) ? x.localeCompare(y) : rank(x) - rank(y))),
    })),
    groups.map((f) => ({
      id: f.id,
      name: cleanName(f.name) || 'Family',
      memberIds: members.filter((m) => m.familyId === f.id).map((m) => m.accountId),
    })),
  );
  return directory;
}

/**
 * The account for a verified phone number, created as a member if it is new. Only call this once the
 * number has been proven to be theirs.
 */
export async function signUp(
  db: Db,
  config: SunnyConfig,
  input: { identity: string; timezone?: string; name?: string },
): Promise<{ account: Account; isNew: boolean }> {
  const identity = normalize(input.identity);
  const timezone = validTimezone(input.timezone) ?? config.timezone;
  const isNew = await db.transaction(async (tx) => {
    // One sign-up at a time per number, so a double tap makes one account.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${identity}))`);
    const [known] = await tx
      .select({ id: accounts.id, role: accounts.role, deletedAt: accounts.deletedAt })
      .from(accountIdentities)
      .innerJoin(accounts, eq(accounts.id, accountIdentities.accountId))
      .where(eq(accountIdentities.identity, identity));
    if (known && !known.deletedAt) return false;
    // A former owner's number still points at their history, which only config.json can reopen.
    if (known?.role === 'owner') throw new NoAccountError('a number the host removed');
    const id = `acc_${randomBytes(8).toString('hex')}`;
    await tx
      .insert(accounts)
      .values({
        id,
        name: cleanName(input.name ?? '') || null,
        role: 'member' satisfies AccountRole,
        timezone,
      });
    await tx
      .insert(accountIdentities)
      .values({ identity, accountId: id })
      .onConflictDoUpdate({ target: accountIdentities.identity, set: { accountId: id } });
    await tx.insert(threadAccounts).values({ threadId: appThreadId(id), accountId: id });
    return true;
  });
  const account = (await refreshAccounts(db, config)).byIdentity(identity);
  if (!account) throw new NoAccountError('a new sign-up');
  if (isNew) log.info('account created', { account: account.id });
  return { account, isNew };
}

/** Change what an account says about itself. */
export async function updateAccount(
  db: Db,
  config: SunnyConfig,
  id: string,
  fields: { name?: string; timezone?: string },
): Promise<Account | null> {
  const timezone = validTimezone(fields.timezone);
  const name = cleanName(fields.name ?? '');
  const set = {
    ...(name ? { name } : {}),
    ...(timezone ? { timezone } : {}),
  };
  if (Object.keys(set).length > 0) await db.update(accounts).set(set).where(eq(accounts.id, id));
  return (await refreshAccounts(db, config)).byId(id);
}

function validTimezone(timezone: string | undefined): string | null {
  if (!timezone) return null;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
    return timezone;
  } catch {
    return null;
  }
}
