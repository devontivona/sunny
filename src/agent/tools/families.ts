import { and, desc, eq, gt, ne } from 'drizzle-orm';
import { accountsOf, type Account, type Family } from '../../accounts/directory.js';
import type { AppMedia } from '../../app-channel/media.js';
import { parsePhone } from '../../app-channel/people.js';
import { appMessages, messages } from '../../db/schema.js';
import {
  createFamily,
  describeMe,
  FamilyError,
  invite,
  shareApp,
  type FamilyDeps,
} from '../../families/index.js';
import { announceInvite } from '../../families/relay.js';
import { familyIndexLines } from '../../memory/index.js';
import type { Runtime } from '../../runtime.js';
import { inline, quoted, RELAY_SENDER, sameName } from '../../untrusted.js';
import type { FamilyInput } from './familySpecs.js';

type Deps = FamilyDeps & Pick<Runtime, 'gateway' | 'store'>;

/** The one they mean, or what to say instead. */
function pick(mine: Family[], asked: string | undefined): Family | string {
  if (mine.length === 0) return 'ERROR: they are not in a family yet. They can start one.';
  const choices = mine.map((f) => `${inline(f.name)} (${f.id})`).join(', ');
  const wanted = asked?.trim();
  if (!wanted) return mine.length === 1 ? mine[0]! : `ERROR: say which family: ${choices}`;
  const found = mine.filter((f) => f.id === wanted || sameName(f.name, wanted));
  if (found.length === 1) return found[0]!;
  return `ERROR: ${found.length ? 'more than one is called that' : 'they are in no family called that'}. Theirs: ${choices}`;
}

/** Whether they typed this number here themselves in the last day, so that nothing they were sent
 *  or that was read for them can have an invite go out. */
async function theyTyped(
  { db, config }: Deps,
  account: Account,
  threadId: string,
  phone: string,
): Promise<boolean> {
  const rows = await db
    .select({
      senderId: messages.senderId,
      isOwner: messages.isOwner,
      text: messages.text,
      app: { text: appMessages.text, media: appMessages.media },
    })
    .from(messages)
    .leftJoin(
      appMessages,
      and(eq(appMessages.id, messages.messageId), eq(appMessages.threadId, messages.threadId)),
    )
    .where(
      and(
        eq(messages.threadId, threadId),
        eq(messages.role, 'user'),
        ne(messages.senderId, RELAY_SENDER),
        gt(messages.createdAt, new Date(Date.now() - 86_400_000)),
      ),
    )
    .orderBy(desc(messages.createdAt))
    .limit(50);
  const people = accountsOf(config);
  return (
    rows
      .filter(
        (r) =>
          (people.byId(r.senderId) ?? people.byIdentity(r.senderId))?.id === account.id ||
          // Devon's app messages carry no address of his.
          (r.isOwner && account.id === 'owner'),
      )
      // In the app, what Sunny gets can also quote a task, which Sunny may have written from anything.
      .map((r) =>
        r.app
          ? [r.app.text, ...(r.app.media as AppMedia[]).map((m) => m.transcript ?? '')].join('\n')
          : r.text,
      )
      .flatMap((text) => text.match(/\+?\(?\d[\d\s().-]{6,}\d/g) ?? [])
      .some((typed) => parsePhone(typed) === phone)
  );
}

export async function execFamily(
  rt: Deps,
  account: Account,
  threadId: string,
  input: FamilyInput,
): Promise<string> {
  const mine = accountsOf(rt.config).familiesOf(account.id);
  try {
    if (input.action === 'list') return await describe(rt, account);
    if (input.action === 'create') {
      const made = await createFamily(rt, account, input.name);
      return `Created ${inline(made.name)} (${made.id}). Only they are in it so far.`;
    }
    const family = pick(mine, input.family);
    if (typeof family === 'string') return family;
    if (input.action === 'invite') {
      const phone = parsePhone(input.phone ?? '');
      if (!phone) return 'ERROR: that is not a whole phone number. Ask them for it.';
      if (!(await theyTyped(rt, account, threadId, phone)))
        return (
          'NOT SENT: I can only invite a number they typed to you here themselves. Ask them to ' +
          'send it, or to invite the person in the app, under Families.'
        );
      const { tell } = await invite(rt, account, family.id, phone, 'chat');
      if (tell) void announceInvite(rt, account, tell, family.name);
      return `Invited ${phone} to ${inline(family.name)}. They join once they accept in the app.`;
    }
    if (!input.app) return 'ERROR: say which app, by its id from app_list.';
    const shared = input.action === 'share_app';
    await shareApp(rt, account, input.app, family.id, shared);
    return shared
      ? `Shared. Everyone in ${inline(family.name)} now has it in their Apps tab.`
      : `${inline(family.name)} no longer has it.`;
  } catch (err) {
    if (err instanceof FamilyError) return `NOT DONE: ${err.message}`;
    throw err;
  }
}

async function describe(rt: Deps, account: Account): Promise<string> {
  // The ids in it go nowhere, so what they are made with doesn't matter.
  const me = await describeMe(rt, account, '');
  const open = me.invites.map(
    (i) =>
      `Invited to ${inline(i.familyName)}${i.from ? ` by ${inline(i.from)}` : ''}. ` +
      `They answer in the app, under Families.`,
  );
  const people = accountsOf(rt.config);
  const list = me.families.map((f) => {
    const notes = familyIndexLines(rt.config, people.family(f.id)!);
    return [
      `${inline(f.name)} (${f.id})`,
      `  In it: ${f.members.map((m) => (m.name ? inline(m.name) : 'someone with no name yet')).join(', ')}`,
      ...(f.invites.length ? [`  Invited: ${f.invites.map((i) => i.phone).join(', ')}`] : []),
      ...(notes.length ? [`  What it shares:\n${quoted(notes.join('\n'))}`] : []),
    ].join('\n');
  });
  return [...(list.length ? list : ['They are not in a family.']), ...open].join('\n');
}
