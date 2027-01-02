import { existsSync, rmSync } from 'node:fs';
import { and, eq, inArray, isNotNull, or, sql } from 'drizzle-orm';
import { asAppGateway } from '../app-channel/gateway.js';
import { appMediaPath, posterPath } from '../app-channel/media.js';
import { boxesDir, createBoxesClient } from '../boxes/client.js';
import { registryFile, type SunnyConfig } from '../config/index.js';
import type { Db } from '../db/client.js';
import {
  accessRequests,
  accountIdentities,
  accounts,
  appDevices,
  appMedia,
  appMessages,
  appFavorites,
  apps,
  appShares,
  callbackEndpoints,
  dreamState,
  families,
  familyInvites,
  messages,
  modelCalls,
  outboundDeliveries,
  outboundStatusEvents,
  scheduleRuns,
  schedules,
  subagentLinks,
  tasks,
  threadAccounts,
  threadCompactions,
} from '../db/schema.js';
import { leaveAllFamilies } from '../families/index.js';
import { videoSheetPath } from '../gateway/media.js';
import type { Gateway } from '../gateway/types.js';
import { logger } from '../logger.js';
import { eraseAccountMemory } from '../memory/index.js';
import type { FileScheduleRegistry } from '../scheduler/index.js';
import { ERASED_PERSON } from '../spend/person.js';
import { commitState } from '../state/index.js';
import { workflowHistory, type RunInput, type WorkflowHistory } from '../workflow/history.js';
import { accountSlug } from './directory.js';
import { refreshAccounts } from './index.js';
import { appThreadId } from './threads.js';

/**
 * Deleting a member: everything that is theirs, everywhere this host keeps it. What stays is other
 * people's (messages they passed on, what they told a family) and what one call cost.
 *
 * Access ends first, then the account is marked deleted, which every run checks before each step.
 * From there each pass may be repeated or cut short at any point: `finishErasures` runs until the
 * account row itself is gone. It goes last, a few minutes later, after one more pass for anything a
 * run already in the middle of a step wrote on its way out.
 */

const log = logger('accounts:erase');

const SETTLE_MS = 3 * 60_000;
const CHECK_EVERY_MS = 5 * 60_000;
/** The app gives up on an answer after 20 seconds. */
const ANSWER_WITHIN_MS = 8_000;

export interface EraseDeps {
  db: Db;
  config: SunnyConfig;
  gateway: Gateway;
  fileSchedules: Pick<FileScheduleRegistry, 'eraseAccount' | 'idsOf'>;
  history?: WorkflowHistory;
}

/**
 * Delete a member. Once this returns they are signed out everywhere and no run of theirs takes
 * another step. Erasing gets `waitMs`, then carries on without the caller; what fails or is cut
 * short is retried until it is gone. False: not a member.
 */
export async function deleteAccount(
  deps: EraseDeps,
  accountId: string,
  waitMs = ANSWER_WITHIN_MS,
): Promise<boolean> {
  const { db, config } = deps;
  const marked = await db.transaction(async (tx) => {
    const [account] = await tx
      .select({ role: accounts.role })
      .from(accounts)
      .where(eq(accounts.id, accountId))
      .for('update');
    if (account?.role !== 'member') return false;
    await revokeDevices(tx as unknown as Db, accountId);
    await tx
      .update(accounts)
      .set({ deletedAt: sql`coalesce(${accounts.deletedAt}, now())`, name: null })
      .where(eq(accounts.id, accountId));
    return true;
  });
  if (!marked) return false;
  await refreshAccounts(db, config);
  log.info('account deleted', { account: accountId });
  const erasing = erase(deps, accountId).catch((err) =>
    log.error('erasing did not finish; it will be tried again', {
      account: accountId,
      err: String(err),
    }),
  );
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([erasing, new Promise((done) => (timer = setTimeout(done, waitMs)))]);
  clearTimeout(timer);
  return true;
}

/** Carry on with every deletion that is not complete. */
export async function finishErasures(deps: EraseDeps, settleMs = SETTLE_MS): Promise<void> {
  const unfinished = await deps.db
    .select({ id: accounts.id, deletedAt: accounts.deletedAt })
    .from(accounts)
    // Owners taken out of config.json keep their history, in case they are put back.
    .where(and(eq(accounts.role, 'member'), isNotNull(accounts.deletedAt)));
  for (const { id, deletedAt } of unfinished) {
    try {
      const running = await erase(deps, id);
      if (running || Date.now() - deletedAt!.getTime() < settleMs) continue;
      await deps.db.delete(accounts).where(eq(accounts.id, id));
      log.info('account erased', { account: id });
    } catch (err) {
      log.error('erasing did not finish; it will be tried again', {
        account: id,
        err: String(err),
      });
    }
  }
}

export function startErasures(deps: EraseDeps): void {
  const run = () =>
    void finishErasures(deps).catch((err) =>
      log.error('could not look for deleted accounts', { err: String(err) }),
    );
  run();
  setInterval(run, CHECK_EVERY_MS).unref();
}

async function revokeDevices(db: Db, accountId: string): Promise<void> {
  const numbers = db
    .select({ identity: accountIdentities.identity })
    .from(accountIdentities)
    .where(eq(accountIdentities.accountId, accountId));
  await db
    .update(appDevices)
    .set({ revoked: true, pushToken: null, deviceHint: null })
    .where(or(eq(appDevices.identity, accountId), inArray(appDevices.identity, numbers)));
}

/**
 * One pass. Whatever says where something else is goes after it, so that a pass cut short leaves
 * nothing the next one can't find: files before their rows, and their phone number last. Returns how
 * many of their runs are still ending.
 */
async function erase(deps: EraseDeps, accountId: string): Promise<number> {
  const { db, config, gateway, fileSchedules, history = workflowHistory(db) } = deps;
  const phones = (
    await db
      .select({ identity: accountIdentities.identity })
      .from(accountIdentities)
      .where(eq(accountIdentities.accountId, accountId))
  ).map((r) => r.identity);
  const threads = [
    ...new Set([
      appThreadId(accountId),
      ...(
        await db
          .select({ threadId: threadAccounts.threadId })
          .from(threadAccounts)
          .where(and(eq(threadAccounts.accountId, accountId), eq(threadAccounts.shared, false)))
      ).map((r) => r.threadId),
    ]),
  ];
  asAppGateway(gateway)?.forget(threads);

  // What would start something, then what is running.
  const children = await db
    .select({ threadId: subagentLinks.childThreadId })
    .from(subagentLinks)
    .where(inArray(subagentLinks.parentThreadId, threads));
  const inboxes = [...threads, ...children.map((c) => c.threadId)];
  const jobs = [
    ...fileSchedules.idsOf(accountId),
    ...(
      await db
        .select({ id: schedules.id })
        .from(schedules)
        .where(or(eq(schedules.accountId, accountId), inArray(schedules.threadId, threads)))
    ).map((r) => r.id),
  ];
  await db
    .delete(scheduleRuns)
    .where(
      or(
        sql`${scheduleRuns.input}->>'accountId' = ${accountId}`,
        jobs.length ? inArray(scheduleRuns.scheduleId, jobs) : sql`false`,
      ),
    );
  await db
    .delete(schedules)
    .where(or(eq(schedules.accountId, accountId), inArray(schedules.threadId, threads)));
  await fileSchedules.eraseAccount(accountId);
  await db.delete(messages).where(inArray(messages.threadId, inboxes)); // nothing left to answer
  const theirs = (input: RunInput) =>
    input.accountId === accountId ||
    [input.threadId, input.parentThreadId, input.childThreadId].some(
      (t) => typeof t === 'string' && inboxes.includes(t),
    );
  // If the engine's records can't be reached, the rest is still erased now.
  const runs = await history.erase(theirs).then(
    (running) => ({ running }),
    (err: unknown) => ({ err }),
  );
  // Nor does their sandbox, and what they put online, hold up the rest. With no folder for it, the
  // service has never run here.
  const unboxed = existsSync(boxesDir(config.runtimeDir))
    ? await createBoxesClient(config.runtimeDir)
        .destroyAccount({ account: accountId })
        .then(
          () => null,
          (err: unknown) => ({ err }),
        )
    : null;

  // Conversation, and what was made from it.
  await eraseMedia(db, config, accountId, threads);
  await db.delete(threadCompactions).where(inArray(threadCompactions.threadId, inboxes));
  await db.delete(subagentLinks).where(inArray(subagentLinks.parentThreadId, threads));
  await db.delete(callbackEndpoints).where(inArray(callbackEndpoints.threadId, threads));
  await db.delete(dreamState).where(eq(dreamState.id, accountId));
  const sent = await db
    .select({ handle: outboundDeliveries.messageHandle, more: outboundDeliveries.earlierHandles })
    .from(outboundDeliveries)
    .where(inArray(outboundDeliveries.threadId, threads));
  const handles = sent.flatMap((s) => [s.handle, ...s.more]);
  if (handles.length)
    await db
      .delete(outboundStatusEvents)
      .where(inArray(outboundStatusEvents.messageHandle, handles));
  await db.delete(outboundDeliveries).where(inArray(outboundDeliveries.threadId, threads));
  await db.delete(tasks).where(eq(tasks.person, accountId));
  await db.delete(appFavorites).where(eq(appFavorites.accountId, accountId));
  await db.delete(appShares).where(eq(appShares.sharedBy, accountId));
  await db.delete(apps).where(eq(apps.person, accountId));
  await eraseAccountMemory(config, accountId);
  rmSync(`${config.runtimeDir}/accounts/${accountSlug(accountId)}`, {
    recursive: true,
    force: true,
  });

  // Their services: the sign-ins went with the directory above, the list is in the state repo.
  const registries = registryFile(`${config.runtimeDir}/accounts/${accountSlug(accountId)}`, '');
  if (existsSync(registries.path)) {
    rmSync(registries.path, { recursive: true, force: true });
    await commitState(config.runtimeDir, 'accounts: erase', [registries.inState]);
  }

  await leaveFamilies(deps, accountId, phones);

  // The cost of each call stays. Its id at OpenRouter is only needed until the price is known.
  await db
    .update(modelCalls)
    .set({
      person: ERASED_PERSON,
      threadId: null,
      taskId: null,
      label: null,
      generationId: sql`case when ${modelCalls.costUsd} is null then ${modelCalls.generationId} end`,
    })
    .where(
      or(
        inArray(modelCalls.person, [accountId, ...phones]),
        inArray(modelCalls.threadId, inboxes),
        jobs.length ? inArray(modelCalls.taskId, jobs) : sql`false`,
      ),
    );

  const known = [accountId, ...phones];
  await db.delete(accessRequests).where(inArray(accessRequests.appIdentity, known));
  await db.delete(appDevices).where(inArray(appDevices.identity, known));
  await db.delete(threadAccounts).where(eq(threadAccounts.accountId, accountId));
  await db.delete(accountIdentities).where(eq(accountIdentities.accountId, accountId));
  await refreshAccounts(db, config);
  if ('err' in runs) throw runs.err;
  if (unboxed) throw unboxed.err;
  return runs.running;
}

async function eraseMedia(
  db: Db,
  config: SunnyConfig,
  accountId: string,
  threads: string[],
): Promise<void> {
  const uploads = await db
    .select({ id: appMedia.id })
    .from(appMedia)
    .where(eq(appMedia.accountId, accountId));
  const shown = await db
    .select({ media: appMessages.media })
    .from(appMessages)
    .where(inArray(appMessages.threadId, threads));
  const ids = new Set([
    ...uploads.map((u) => u.id),
    ...shown.flatMap((m) => (m.media as { id: string }[]).map(({ id }) => id)),
  ]);
  for (const id of ids) {
    const path = appMediaPath(config.runtimeDir, id);
    if (!path) continue;
    for (const file of [posterPath(path), videoSheetPath(path), path])
      rmSync(file, { force: true });
  }
  await db.delete(appMessages).where(inArray(appMessages.threadId, threads));
  await db.delete(appMedia).where(eq(appMedia.accountId, accountId));
}

/** Leave every family, then forget their number in invites and their name on what they started. */
async function leaveFamilies(deps: EraseDeps, accountId: string, phones: string[]): Promise<void> {
  const { db } = deps;
  await leaveAllFamilies(deps, accountId);
  if (phones.length) await db.delete(familyInvites).where(inArray(familyInvites.phone, phones));
  await db
    .update(familyInvites)
    .set({ invitedBy: null })
    .where(eq(familyInvites.invitedBy, accountId));
  await db.update(families).set({ createdBy: null }).where(eq(families.createdBy, accountId));
}
