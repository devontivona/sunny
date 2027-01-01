import { createHmac, randomBytes } from 'node:crypto';
import { and, asc, eq, gt, inArray, isNull, or, sql } from 'drizzle-orm';
import { HOME_FAMILY, type Account } from '../accounts/directory.js';
import { accountsOf, refreshAccounts } from '../accounts/index.js';
import { parsePhone } from '../app-channel/people.js';
import type { SunnyConfig } from '../config/index.js';
import type { Db } from '../db/client.js';
import {
  accountIdentities,
  accounts,
  appShares,
  apps,
  families,
  familyInvites,
  familyMembers,
  type AppRow,
} from '../db/schema.js';
import { removeFamilyMemory } from '../memory/index.js';
import { taskPerson } from '../tasks/index.js';
import { cleanName } from '../untrusted.js';

/**
 * Families: the one way anything is shared between accounts. Being in one gives you its notes, the
 * apps its members chose to share, and messages through Sunny, for as long as you are in it.
 *
 * Membership is decided by the tables under a lock on the family, then read everywhere else from
 * the directory, which is reloaded before any of these return. Locks are taken in the order
 * account, family, invite.
 */

/** Refused, with a sentence for the person who asked. */
export class FamilyError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409 | 429,
    message: string,
  ) {
    super(message);
    this.name = 'FamilyError';
  }
}

export interface FamilyDeps {
  db: Db;
  config: SunnyConfig;
}
type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

const MAX_FAMILIES = 20;
const MAX_INVITES_A_DAY = 30;
const DAY_MS = 86_400_000;
/** An invite nobody answers goes away. */
const INVITE_LASTS_MS = 30 * DAY_MS;

const gone = () => new FamilyError(404, 'You’re not in that family.');
const ago = (ms: number) => new Date(Date.now() - ms);

const isHome = (familyId: string) => familyId === HOME_FAMILY.id;

function familyName(name: unknown): string {
  const clean = cleanName(typeof name === 'string' ? name : '');
  if (!clean) throw new FamilyError(400, 'It needs a name.');
  return clean;
}

/** Hold the account still: a deleted one joins and starts nothing. */
async function lockAccount(tx: Tx, accountId: string): Promise<void> {
  const [row] = await tx
    .select({ id: accounts.id })
    .from(accounts)
    .where(and(eq(accounts.id, accountId), isNull(accounts.deletedAt)))
    .for('no key update');
  if (!row) throw new FamilyError(403, 'That account is gone.');
  const [{ count } = { count: 0 }] = await tx
    .select({ count: sql<number>`count(*)::int` })
    .from(familyMembers)
    .where(eq(familyMembers.accountId, accountId));
  if (count >= MAX_FAMILIES)
    throw new FamilyError(409, `You can be in ${MAX_FAMILIES} families at most.`);
}

/** Hold the family still. Everyone who changes who is in it, or what they share, does this first. */
async function lockFamily(tx: Tx, familyId: string): Promise<boolean> {
  const rows = await tx
    .select({ id: families.id })
    .from(families)
    .where(eq(families.id, familyId))
    .for('update');
  return rows.length > 0;
}

async function isMember(tx: Tx, familyId: string, accountId: string): Promise<boolean> {
  const rows = await tx
    .select({ id: familyMembers.accountId })
    .from(familyMembers)
    .where(and(eq(familyMembers.familyId, familyId), eq(familyMembers.accountId, accountId)));
  return rows.length > 0;
}

export async function createFamily(
  { db, config }: FamilyDeps,
  actor: Account,
  name: unknown,
): Promise<{ id: string; name: string }> {
  const family = { id: `fam_${randomBytes(8).toString('hex')}`, name: familyName(name) };
  await db.transaction(async (tx) => {
    await lockAccount(tx, actor.id);
    await tx.insert(families).values({ ...family, createdBy: actor.id });
    await tx.insert(familyMembers).values({ familyId: family.id, accountId: actor.id });
  });
  await refreshAccounts(db, config);
  return family;
}

export async function renameFamily(
  { db, config }: FamilyDeps,
  actor: Account,
  familyId: string,
  name: unknown,
): Promise<void> {
  const clean = familyName(name);
  await db.transaction(async (tx) => {
    if (!(await lockFamily(tx, familyId)) || !(await isMember(tx, familyId, actor.id)))
      throw gone();
    await tx.update(families).set({ name: clean }).where(eq(families.id, familyId));
  });
  await refreshAccounts(db, config);
}

/**
 * Invite a phone number. The answer is the same whether or not it has an account, is already in the
 * family, or just said no, so nothing can be learned about a number by inviting it.
 *
 * Home holds its owners' household matters, so only an owner may invite someone there, and only
 * from the app: Sunny always refuses (`via: 'chat'`), whoever seems to be asking.
 *
 * Returns whom to tell, when the number is someone's and they haven't been told much lately. That
 * is for the server alone.
 */
export async function invite(
  { db, config }: FamilyDeps,
  actor: Account,
  familyId: string,
  number: unknown,
  via: 'app' | 'chat',
): Promise<{ tell: Account | null; familyName: string }> {
  const phone = parsePhone(typeof number === 'string' ? number : '');
  if (!phone) throw new FamilyError(400, 'That doesn’t look like a phone number.');
  const family = accountsOf(config)
    .familiesOf(actor.id)
    .find((f) => f.id === familyId);
  if (!family) throw gone();
  if (isHome(familyId) && actor.role !== 'owner')
    throw new FamilyError(403, `Only an owner can invite someone to ${family.name}.`);
  if (isHome(familyId) && via === 'chat')
    throw new FamilyError(
      403,
      `Inviting someone to ${family.name} is only done in the app, under Families.`,
    );
  if (actor.identities.includes(phone)) throw new FamilyError(400, 'That’s your own number.');

  const recent = await db.transaction(async (tx) => {
    if (!(await lockFamily(tx, familyId)) || !(await isMember(tx, familyId, actor.id)))
      throw gone();
    const sentToday = gt(familyInvites.createdAt, ago(DAY_MS));
    const mine = await tx
      .select({ id: familyInvites.id })
      .from(familyInvites)
      .where(and(eq(familyInvites.invitedBy, actor.id), sentToday));
    if (mine.length >= MAX_INVITES_A_DAY)
      throw new FamilyError(429, 'That’s a lot of invites for one day. Try again tomorrow.');
    const theirs = await tx
      .select({ familyId: familyInvites.familyId, status: familyInvites.status })
      .from(familyInvites)
      .where(
        and(
          eq(familyInvites.phone, phone),
          or(sentToday, gt(familyInvites.respondedAt, ago(DAY_MS))),
        ),
      );
    const here = theirs.filter((i) => i.familyId === familyId);
    // They said no today. Leave them be, and don't say so.
    if (here.some((i) => i.status === 'declined')) return theirs.length;
    await tx
      .insert(familyInvites)
      .values({ familyId, phone, invitedBy: actor.id })
      .onConflictDoUpdate({
        target: [familyInvites.familyId, familyInvites.phone],
        targetWhere: sql`${familyInvites.status} = 'pending'`,
        set: { invitedBy: actor.id, createdAt: new Date() },
      });
    return here.length > 0 ? Infinity : theirs.length;
  });
  const account = accountsOf(config).byIdentity(phone);
  const told = !account || recent >= 3 || family.memberIds.includes(account.id);
  return { tell: told ? null : account, familyName: family.name };
}

/** Invites this person could accept right now, newest last. */
async function openInvites({ db, config }: FamilyDeps, actor: Account) {
  if (actor.identities.length === 0) return [];
  const rows = await db
    .select()
    .from(familyInvites)
    .where(
      and(
        inArray(familyInvites.phone, actor.identities),
        eq(familyInvites.status, 'pending'),
        gt(familyInvites.createdAt, ago(INVITE_LASTS_MS)),
      ),
    )
    .orderBy(asc(familyInvites.createdAt));
  const people = accountsOf(config);
  return rows.flatMap((row) => {
    const family = people.family(row.familyId);
    const from = people.byId(row.invitedBy);
    // An invite is only as good as the person behind it still being there to make it.
    if (!family || !from || !family.memberIds.includes(from.id)) return [];
    if (family.memberIds.includes(actor.id)) return [];
    if (isHome(family.id) && from.role !== 'owner') return [];
    return [{ id: row.id, family, from }];
  });
}

export async function answerInvite(
  deps: FamilyDeps,
  actor: Account,
  inviteId: string,
  accept: boolean,
): Promise<void> {
  const { db, config } = deps;
  const missing = new FamilyError(404, 'That invite is no longer open.');
  const answer = accept ? 'accepted' : 'declined';
  const open = (await openInvites(deps, actor)).find((i) => i.id === inviteId);
  if (!open) {
    // A second tap on the same button is not an error.
    const mine = await db
      .select({ id: familyInvites.id, familyId: familyInvites.familyId })
      .from(familyInvites)
      .where(and(inArray(familyInvites.phone, actor.identities), eq(familyInvites.status, answer)));
    const before = mine.find((i) => i.id === inviteId);
    if (!before) throw missing;
    // The first tap may be saved and not in the directory yet.
    const inIt = (await refreshAccounts(db, config)).familiesOf(actor.id);
    if (!accept || inIt.some((f) => f.id === before.familyId)) return;
    throw missing;
  }
  await db.transaction(async (tx) => {
    if (accept) await lockAccount(tx, actor.id);
    if (!(await lockFamily(tx, open.family.id))) throw missing;
    const [row] = await tx
      .select({ status: familyInvites.status, invitedBy: familyInvites.invitedBy })
      .from(familyInvites)
      .where(eq(familyInvites.id, inviteId))
      .for('update');
    // Answered, or its sender left, while this waited for the lock.
    if (row?.status === answer && (!accept || (await isMember(tx, open.family.id, actor.id))))
      return;
    if (row?.status !== 'pending' || !row.invitedBy) throw missing;
    if (!(await isMember(tx, open.family.id, row.invitedBy))) throw missing;
    if (accept)
      await tx
        .insert(familyMembers)
        .values({ familyId: open.family.id, accountId: actor.id })
        .onConflictDoNothing();
    // Every number of theirs, so no other invite here is left to let them back in later.
    await tx
      .update(familyInvites)
      .set({ status: answer, respondedAt: new Date() })
      .where(
        and(
          eq(familyInvites.familyId, open.family.id),
          inArray(familyInvites.phone, actor.identities),
          inArray(familyInvites.status, accept ? ['pending', 'declined'] : ['pending']),
        ),
      );
  });
  await refreshAccounts(db, config);
}

/**
 * Leave. What they shared stops being shared and the invites they sent stop working. When the last
 * person goes, the family and its notes go too. Home is the exception: its last member stays, since
 * nobody could ever be let back in to the household's notes.
 */
export async function leaveFamily(
  deps: FamilyDeps,
  actor: Account,
  familyId: string,
): Promise<void> {
  const left = await depart(deps, actor.id, familyId, false);
  if (!left) throw gone();
}

/** For deleting an account: leave them all, whatever is left behind. */
export async function leaveAllFamilies(deps: FamilyDeps, accountId: string): Promise<void> {
  const rows = await deps.db
    .select({ id: familyMembers.familyId })
    .from(familyMembers)
    .where(eq(familyMembers.accountId, accountId));
  for (const { id } of rows) await depart(deps, accountId, id, true);
}

async function depart(
  { db, config }: FamilyDeps,
  accountId: string,
  familyId: string,
  always: boolean,
): Promise<boolean> {
  const result = await db.transaction(async (tx) => {
    if (!(await lockFamily(tx, familyId)) || !(await isMember(tx, familyId, accountId)))
      return 'not in it';
    const others = await tx
      .select({ id: familyMembers.accountId })
      .from(familyMembers)
      .innerJoin(accounts, eq(accounts.id, familyMembers.accountId))
      .where(
        and(
          eq(familyMembers.familyId, familyId),
          isNull(accounts.deletedAt),
          sql`${familyMembers.accountId} <> ${accountId}`,
        ),
      );
    const last = others.length === 0;
    if (last && isHome(familyId) && !always)
      throw new FamilyError(409, 'You’re the last one here, and its notes need someone.');
    if (last && !isHome(familyId)) {
      // Its members, invites and shares go with it.
      await tx.delete(families).where(eq(families.id, familyId));
      return 'empty';
    }
    await tx
      .delete(familyMembers)
      .where(and(eq(familyMembers.familyId, familyId), eq(familyMembers.accountId, accountId)));
    await tx
      .delete(appShares)
      .where(and(eq(appShares.familyId, familyId), eq(appShares.sharedBy, accountId)));
    await tx
      .update(familyInvites)
      .set({ status: 'cancelled' })
      .where(
        and(
          eq(familyInvites.familyId, familyId),
          eq(familyInvites.status, 'pending'),
          // Those they sent, and any still waiting for them: coming back takes a new one.
          or(
            eq(familyInvites.invitedBy, accountId),
            inArray(
              familyInvites.phone,
              tx
                .select({ identity: accountIdentities.identity })
                .from(accountIdentities)
                .where(eq(accountIdentities.accountId, accountId)),
            ),
          ),
        ),
      );
    return 'left';
  });
  // Even when there was nothing to do: an earlier try may have stopped between the two.
  await refreshAccounts(db, config);
  if (result === 'empty') await removeFamilyMemory(config, familyId);
  return result !== 'not in it';
}

/** Let a family see one of your own apps, or stop. */
export async function shareApp(
  { db }: FamilyDeps,
  actor: Account,
  appId: string,
  familyId: string,
  shared: boolean,
): Promise<void> {
  await db.transaction(async (tx) => {
    if (!(await lockFamily(tx, familyId)) || !(await isMember(tx, familyId, actor.id)))
      throw gone();
    const [app] = await tx
      .select({ id: apps.id })
      .from(apps)
      .where(and(eq(apps.id, appId), eq(apps.person, taskPerson(actor).key)));
    if (!app) throw new FamilyError(404, 'That app isn’t one of yours.');
    if (shared)
      await tx
        .insert(appShares)
        .values({ appId, familyId, sharedBy: actor.id })
        .onConflictDoNothing();
    else
      await tx
        .delete(appShares)
        .where(and(eq(appShares.appId, appId), eq(appShares.familyId, familyId)));
  });
}

export interface SeenApp {
  app: AppRow;
  /** Families it is shared with that the person looking is in. */
  familyIds: string[];
  /** Null for their own. */
  owner: Account | null;
}

/** Their own apps, then the ones shared with them. */
export async function appsFor({ db, config }: FamilyDeps, viewer: Account): Promise<SeenApp[]> {
  const people = accountsOf(config);
  const mine = people.familiesOf(viewer.id);
  const key = taskPerson(viewer).key;
  const own = await db
    .select()
    .from(apps)
    .where(eq(apps.person, key))
    .orderBy(sql`lower(${apps.name})`, asc(apps.id));
  const shares = mine.length
    ? await db
        .select({ app: apps, familyId: appShares.familyId, sharedBy: appShares.sharedBy })
        .from(appShares)
        .innerJoin(apps, eq(apps.id, appShares.appId))
        .where(
          inArray(
            appShares.familyId,
            mine.map((f) => f.id),
          ),
        )
        .orderBy(sql`lower(${apps.name})`, asc(apps.id))
    : [];
  const seen = new Map<string, SeenApp>(
    own.map((app) => [app.id, { app, familyIds: [], owner: null }]),
  );
  for (const { app, familyId, sharedBy } of shares) {
    const owner = people.byId(sharedBy);
    // Shared by someone who is no longer in the family: as if it never was.
    if (!owner || !mine.some((f) => f.id === familyId && f.memberIds.includes(sharedBy))) continue;
    const entry = seen.get(app.id) ?? { app, familyIds: [], owner };
    entry.familyIds.push(familyId);
    seen.set(app.id, entry);
  }
  return [...seen.values()];
}

/** What a family is told an account's id is. Kate's is her phone number, which isn't theirs to see. */
export function publicId(accountId: string, secret: string): string {
  if (!accountId.startsWith('+')) return accountId;
  const hash = createHmac('sha256', `${secret}:public-id`).update(accountId).digest('hex');
  return `acc_${hash.slice(0, 16)}`;
}

/** Who someone is, their families, and the invites waiting for them. */
export async function describeMe(deps: FamilyDeps, actor: Account, secret: string) {
  const people = accountsOf(deps.config);
  const mine = people.familiesOf(actor.id);
  const sent = mine.length
    ? await deps.db
        .select()
        .from(familyInvites)
        .where(
          and(
            inArray(
              familyInvites.familyId,
              mine.map((f) => f.id),
            ),
            // A no looks like no answer yet.
            inArray(familyInvites.status, ['pending', 'declined']),
            gt(familyInvites.createdAt, ago(INVITE_LASTS_MS)),
          ),
        )
        .orderBy(asc(familyInvites.createdAt))
    : [];
  return {
    id: publicId(actor.id, secret),
    name: actor.name,
    role: actor.role,
    families: mine.map((f) => {
      const waiting = new Map(
        sent
          .filter((i) => i.familyId === f.id && i.invitedBy && f.memberIds.includes(i.invitedBy))
          .map((i) => [i.phone, { id: i.id, phone: i.phone }]),
      );
      return {
        id: f.id,
        name: f.name,
        members: f.memberIds.flatMap((id) => {
          const member = people.byId(id);
          return member ? [{ id: publicId(id, secret), name: member.name }] : [];
        }),
        invites: [...waiting.values()],
      };
    }),
    invites: (await openInvites(deps, actor)).map(({ id, family, from }) => ({
      id,
      familyName: family.name,
      from: from.name,
    })),
  };
}
