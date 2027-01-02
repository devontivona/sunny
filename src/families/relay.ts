import { randomUUID } from 'node:crypto';
import { accountsOf, type Account, type AccountDirectory } from '../accounts/directory.js';
import { homeThread } from '../app-channel/proactive.js';
import { sendableMedia } from '../app-channel/ownership.js';
import { kindForMediaType, type AttachmentRef } from '../gateway/media.js';
import type { SunnyConfig } from '../config/index.js';
import type { Runtime } from '../runtime.js';
import { logger } from '../logger.js';
import { isHousehold } from '../memory/index.js';
import { inline, NAME_MAX, sameName } from '../untrusted.js';
import { secretIn } from './consent.js';

/**
 * Passing a message from one person to another in their family. Code, not the model, says who it is
 * from, and it is stored in the recipient's history as that person's words (`appendRelay`), never
 * as Sunny's: a friend must not be able to put words in the mouth of an owner's Sunny.
 */

const log = logger('families:relay');
type Deps = Pick<Runtime, 'config' | 'db' | 'gateway' | 'store'>;

const lastFour = (account: Account) =>
  account.identities.find((i) => i.startsWith('+'))?.slice(-4) ?? account.id.slice(-4);

/** What to call `from` when writing to `to`. Names are chosen by their owners, so one that `to`
 *  could take for someone else, for themselves or for Sunny comes with part of a phone number, and
 *  says it is not them. In the owners' household each is who they seem, whoever takes their name. */
export function senderLabel(config: SunnyConfig, from: Account, to: Account): string {
  const people = accountsOf(config);
  const shared = people.familiesOf(to.id).find((f) => f.memberIds.includes(from.id));
  if (!from.name) return `Someone in ${shared?.name ?? 'your family'} (…${lastFour(from)})`;
  const others = people.reachableFrom(to.id).filter((a) => a.id !== from.id);
  const taken = ['Sunny', ...others.flatMap((a) => a.name ?? [])];
  const housemates = people
    .familiesOf(to.id)
    .some((f) => f.memberIds.includes(from.id) && isHousehold(config, f));
  return !housemates && taken.some((name) => sameName(name, from.name!))
    ? `Someone else called ${from.name} (…${lastFour(from)})`
    : from.name;
}

/** Whom `who` means, or what to tell the model instead. */
function findRecipient(
  people: AccountDirectory,
  from: Account,
  who: string,
): { account: Account } | { refusal: string } {
  const exact = people.resolveFrom(from.id, who);
  if (exact) return { account: exact };
  const others = people.reachableFrom(from.id).filter((a) => a.id !== from.id);
  // "Ada (…0003)", as listed below when a name is not enough.
  const [, name = who, digits] =
    /^(?:Someone else called )?(.*?)\s*\(?(?:…|\.{3})(\w{4})\)?$/u.exec(who.trim()) ?? [];
  const named = others.filter(
    (a) => (!name || sameName(a.name ?? '', name)) && (!digits || lastFour(a) === digits),
  );
  if (named.length === 1) return { account: named[0]! };
  const options = (named.length > 1 ? named : others).map((a) =>
    named.length > 1 || !a.name
      ? inline(`${a.name ?? ''} (…${lastFour(a)})`.trim(), NAME_MAX + 10)
      : inline(a.name),
  );
  return {
    refusal:
      named.length > 1
        ? `There is more than one: ${options.join(', ')}. Nothing was sent. Ask which.`
        : `I can only message people in a family with ${from.name ?? 'this person'} (right now: ` +
          `${options.join(', ') || 'nobody'}). ${inline(who, 60)} isn't one of them, so I didn't ` +
          `send anything.`,
  };
}

/** Put a message in the recipient's conversation and history. */
async function pass(
  rt: Deps,
  from: Account,
  to: Account,
  message: { label: string; wire: string; text: string; image?: string },
): Promise<{ error?: string }> {
  const threadId = await homeThread(rt, to);
  const attachment = message.image ? { pathOrUrl: message.image, required: true } : undefined;
  const sent = await rt.gateway.send(
    threadId,
    { text: message.wire, ...(attachment ? { attachment } : {}) },
    { persist: false },
  );
  if (attachment && (sent?.mediaError || !sent?.media))
    return { error: sent?.mediaError ?? 'the channel could not attach the image' };
  const { media } = sent ?? {};
  // Its name came from whoever sent it.
  const files: AttachmentRef[] = media
    ? [
        {
          path: 'path' in media ? media.path : null,
          mediaType: media.mediaType,
          kind: kindForMediaType(media.mediaType),
          name: 'an attachment to that message',
          size: 0,
          direction: 'inbound',
          ...('path' in media ? {} : { error: 'it was sent as a link' }),
        },
      ]
    : [];
  // Already delivered: failing here would make the caller's step retry and send it twice.
  await rt.store
    .appendRelay(threadId, {
      messageId: sent?.messageId || randomUUID(),
      channel: threadId.startsWith('app:') ? 'app' : 'imessage',
      relay: { from: { name: message.label }, text: message.text },
      wire: message.wire,
      files,
    })
    .catch((err) => log.error('passed-on message missing from history', { err: String(err) }));
  return {};
}

/** The `message` tool, for a person. Returns what the model is told. */
export async function passMessage(
  rt: Deps,
  from: Account,
  recipient: string,
  text: string,
  opts: { image?: string; /** Who already gets this run's report. */ readerId?: string } = {},
): Promise<string> {
  const people = accountsOf(rt.config);
  const found = findRecipient(people, from, recipient);
  if ('refusal' in found) return found.refusal;
  const to = found.account;
  const name = to.name ? inline(to.name) : 'them';
  if (to.id === opts.readerId)
    return `${name} already receives this run's report — put it in your final report instead of messaging them.`;

  let image: string | undefined;
  if (opts.image) {
    try {
      image = await sendableMedia(rt.db, rt.config, from, opts.image);
    } catch (err) {
      return `NOT sent to ${name}: ${err instanceof Error ? err.message : String(err)}. Nothing was delivered (not even the text).`;
    }
  }
  if (to.id === from.id) {
    // A run with no other voice, telling its own person something: that is Sunny speaking.
    const attachment = image ? { pathOrUrl: image, required: true } : undefined;
    const sent = await rt.gateway.send(
      await homeThread(rt, to),
      { text, ...(attachment ? { attachment } : {}) },
      { persist: true },
    );
    return image && (sent?.mediaError || !sent?.media)
      ? `NOT sent to ${name}: ${sent?.mediaError ?? 'the channel could not attach the image'}.`
      : `Sent to ${name}.`;
  }

  const secret = await secretIn(rt, from, to, text);
  if (secret) return secret;

  const label = senderLabel(rt.config, from, to);
  const wire = `From ${label}:\n${text}`;
  const { error } = await pass(rt, from, to, { label, wire, text, image });
  if (error)
    return (
      `NOT sent to ${name}: ${error}. Nothing was delivered (not even the text). Fix the image ` +
      `and retry, or resend without it.`
    );
  return image ? `Sent to ${name} (with image).` : `Sent to ${name}.`;
}

/** Tell someone with an account that they've been invited. Best effort: the invite is in the app. */
export async function announceInvite(
  rt: Deps,
  from: Account,
  to: Account,
  familyName: string,
): Promise<void> {
  try {
    const label = from.name ? senderLabel(rt.config, from, to) : 'Someone';
    const text = `invited you to join a family called ${inline(familyName)}.`;
    const wire = `${label} ${text} You can answer in the Sunny app, under Families.`;
    await pass(rt, from, to, { label, wire, text: `(An invite, to answer in the app) ${text}` });
  } catch (err) {
    log.warn('could not tell someone about an invite', { err: String(err) });
  }
}
