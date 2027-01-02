import { and, asc, eq, gt, gte, isNull, lte } from 'drizzle-orm';
import { accountsOf } from '../accounts/directory.js';
import { dailyBoxesLine } from '../boxes/report.js';
import type { SunnyConfig } from '../config/index.js';
import type { Db } from '../db/client.js';
import { accounts, modelCalls, spendReadings, type ModelCallRow } from '../db/schema.js';
import { isGroupThreadId } from '../gateway/threadId.js';
import { priceUnpricedCalls, takeReading } from './ledger.js';
import { ERASED_PERSON, personForRun, spendPerson, type SpendPerson } from './person.js';

/**
 * The daily spending message, written and sent by code alone (the `spending` schedule): no model
 * sees the numbers before Devon does.
 */

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
const TOP_TASKS = 5;
const TOP_PEOPLE = 6;
/** Days of history needed before calling anything unusual. */
const MIN_HISTORY_DAYS = 3;
const UNUSUAL_RATIO = 2;
/** Below this, a big ratio is still small money. */
const UNUSUAL_USD = 1;
/** Smallest amount that shows as a cent. */
const CENT = 0.005;
/** OpenRouter's total runs about half a minute behind, so a busy moment can look like a shortfall. */
const LAG_TOLERANCE = 0.02;
const LAG_TOLERANCE_USD = 0.05;

export interface SpendLine {
  name: string;
  usd: number;
}

export interface SpendReport {
  /** Recorded plus unattributed. */
  totalUsd: number;
  /** Billed by OpenRouter but not tied to anyone. Null when OpenRouter couldn't be checked. */
  unattributedUsd: number | null;
  people: SpendLine[];
  tasks: SpendLine[];
  /** When recording began, if that was inside these 24 hours. */
  recordingSince: Date | null;
  /** Who signed up in these 24 hours. */
  joined: string[];
  notes: string[];
}

/** Labels are written by models and, for friends, by people we don't control. Keep them to one
 *  short line of plain words: the message stays in the chat history Sunny reads. */
export function plainLabel(label: string | null | undefined): string {
  return (label ?? '')
    .replace(/[^\p{L}\p{N}' &,+-]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 40)
    .trim();
}

export const dollars = (usd: number): string =>
  usd > 0 && usd < CENT ? 'under $0.01' : `$${usd.toFixed(2)}`;

interface Named {
  who: { key: string; name: string };
  task: { key: string; name: string; recurring: boolean };
}

/** Who a call was for and what someone would call the work. Null = we can't tell. */
function describe(call: ModelCallRow, person: SpendPerson | null): Named | null {
  if (!call.kind) return null;
  const { threadId } = call;
  const name = plainLabel(person?.name);
  const who = person
    ? { key: person.id, name: name || 'Someone without a name' }
    : !threadId && !call.person
      ? { key: 'sunny', name: "Sunny's own upkeep" }
      : call.person === ERASED_PERSON
        ? { key: 'erased', name: 'Deleted accounts' }
        : threadId && isGroupThreadId(threadId)
          ? { key: 'group', name: 'Group chats' }
          : threadId?.startsWith('loopback:')
            ? { key: 'test', name: 'Test channel' }
            : { key: 'unknown', name: 'Someone not on the list' };

  if (call.kind === 'chat') {
    const chat = person
      ? `chat with ${name || 'someone without a name'}`
      : { group: 'group chats', test: 'test chats', erased: 'chats with deleted accounts' }[
          who.key
        ];
    return {
      who,
      task: {
        key: `chat:${who.key}`,
        name: chat ?? 'chat with someone not on the list',
        recurring: true,
      },
    };
  }
  const label = plainLabel(call.label);
  const owner = person ? `, ${name || 'unnamed'}` : '';
  if (call.kind === 'scheduled') {
    return {
      who,
      task: {
        key: `scheduled:${label ? (call.taskId ?? label) : who.key}`,
        name: label ? `${label} (scheduled${owner})` : `unnamed reminders${owner}`,
        recurring: true,
      },
    };
  }
  return {
    who,
    task: {
      key: `subagent:${who.key}:${label}`,
      name: `${label || 'unnamed'} (subagent${owner})`,
      recurring: false,
    },
  };
}

const sum = (calls: readonly ModelCallRow[]) => calls.reduce((n, c) => n + (c.costUsd ?? 0), 0);

interface Tally extends SpendLine {
  recurring: boolean;
}

function add(into: Map<string, Tally>, key: string, name: string, usd: number, recurring: boolean) {
  const line = into.get(key) ?? { name, usd: 0, recurring };
  line.usd += usd;
  line.name = name; // the newest name wins, so a rename doesn't split a task
  into.set(key, line);
}

function ranked(lines: Map<string, Tally>): SpendLine[] {
  return [...lines.values()]
    .filter((l) => l.usd > 0)
    .sort((a, b) => b.usd - a.usd || a.name.localeCompare(b.name))
    .map(({ name, usd }) => ({ name, usd }));
}

export async function buildSpendReport(
  db: Db,
  config: SunnyConfig,
  now = new Date(),
): Promise<SpendReport> {
  const ago = (ms: number) => new Date(now.getTime() - ms);
  const since = ago(DAY_MS);
  const calls = await db
    .select()
    .from(modelCalls)
    .where(and(gte(modelCalls.at, ago(8 * DAY_MS)), lte(modelCalls.at, now)))
    .orderBy(asc(modelCalls.at), asc(modelCalls.id));
  const readings = await db
    .select()
    .from(spendReadings)
    .where(and(gte(spendReadings.at, ago(8 * DAY_MS)), lte(spendReadings.at, now)))
    .orderBy(asc(spendReadings.at));
  const today = calls.filter((c) => c.at > since);

  const runs = new Map<string, SpendPerson | null>();
  const runKey = (c: ModelCallRow) => JSON.stringify([c.threadId, c.person]);
  for (const call of calls) {
    const key = runKey(call);
    if (!runs.has(key)) runs.set(key, await personForRun(db, config, call));
  }
  const nameCall = (call: ModelCallRow) => describe(call, runs.get(runKey(call)) ?? null);

  const people = new Map<string, Tally>();
  const tasks = new Map<string, Tally>();
  let unknownUsd = 0;
  for (const call of today) {
    const usd = call.costUsd ?? 0;
    const named = nameCall(call);
    if (!named) {
      unknownUsd += usd;
      continue;
    }
    add(people, named.who.key, named.who.name, usd, true);
    add(tasks, named.task.key, named.task.name, usd, named.task.recurring);
  }

  const notes: string[] = [];
  const time = (at: Date) =>
    at.toLocaleString('en-US', {
      timeZone: config.timezone,
      weekday: 'short',
      hour: 'numeric',
      minute: '2-digit',
    });

  // What OpenRouter billed between two readings, less what we recorded between the same moments.
  const last = readings.at(-1);
  const base = readings.reduce<(typeof readings)[number] | undefined>((best, r) => {
    const off = (x: { at: Date }) => Math.abs(x.at.getTime() - since.getTime());
    return !best || off(r) < off(best) ? r : best;
  }, undefined);
  let gapUsd: number | null = null;
  if (base && last && last.at > base.at && last.totalUsd >= base.totalUsd) {
    const billed = last.totalUsd - base.totalUsd;
    const recorded = sum(calls.filter((c) => c.at > base.at && c.at <= last.at));
    gapUsd = Math.max(0, billed - recorded);
    if (recorded - billed > Math.max(LAG_TOLERANCE_USD, billed * LAG_TOLERANCE)) {
      notes.push(
        `OpenRouter shows ${dollars(recorded - billed)} less than I recorded, so its total may be running behind.`,
      );
    }
    if (now.getTime() - last.at.getTime() > 2 * HOUR_MS) {
      notes.push(`Last checked against OpenRouter ${time(last.at)}.`);
    }
  } else {
    notes.push('Could not check this against OpenRouter, so anything unrecorded is missing.');
  }

  const began = [calls[0]?.at, readings[0]?.at]
    .filter((d): d is Date => d !== undefined)
    .sort((a, b) => a.getTime() - b.getTime())[0];
  const recordedUsd = sum(today);

  // Whole days before today that recording covered, newest first.
  const historyDays = began
    ? Math.min(7, Math.floor((since.getTime() - began.getTime()) / DAY_MS))
    : 0;
  if (historyDays >= MIN_HISTORY_DAYS) {
    const past = calls.filter((c) => c.at <= since && c.at > ago((historyDays + 1) * DAY_MS));
    const usual = sum(past) / historyDays;
    if (Math.abs(recordedUsd - usual) >= UNUSUAL_USD) {
      if (recordedUsd >= usual * UNUSUAL_RATIO) {
        notes.unshift(`Higher than usual: the daily average was ${dollars(usual)}.`);
      } else if (recordedUsd * UNUSUAL_RATIO <= usual) {
        notes.unshift(`Lower than usual: the daily average was ${dollars(usual)}.`);
      }
    }
    const pastTasks = new Map<string, number>();
    for (const call of past) {
      const key = nameCall(call)?.task.key;
      if (key) pastTasks.set(key, (pastTasks.get(key) ?? 0) + (call.costUsd ?? 0));
    }
    // One-off subagents have no usual cost to compare with.
    const jump = [...tasks]
      .filter(([, t]) => t.recurring)
      .map(([key, t]) => ({ ...t, usual: (pastTasks.get(key) ?? 0) / historyDays }))
      .filter((t) => t.usd - t.usual >= UNUSUAL_USD && t.usd >= t.usual * UNUSUAL_RATIO)
      .sort((a, b) => b.usd - b.usual - (a.usd - a.usual))[0];
    if (jump) {
      notes.push(
        jump.usual > 0
          ? `Biggest jump: ${jump.name}, usually ${dollars(jump.usual)} a day.`
          : `New this week: ${jump.name}.`,
      );
    }
  }
  const unpriced = today.filter((c) => c.costUsd === null).length;
  if (unpriced > 0) {
    notes.push(
      `${unpriced} ${unpriced === 1 ? 'call has' : 'calls have'} no price yet` +
        (gapUsd === null ? '.' : ', so any cost is under unattributed.'),
    );
  }

  const signUps = await db
    .select({ id: accounts.id })
    .from(accounts)
    .where(
      and(
        eq(accounts.role, 'member'),
        isNull(accounts.deletedAt),
        gt(accounts.createdAt, since),
        lte(accounts.createdAt, now),
      ),
    )
    .orderBy(asc(accounts.createdAt));
  const joined = signUps.flatMap(({ id }) => {
    const account = accountsOf(config).byId(id);
    return account ? [plainLabel(spendPerson(account).name) || 'Someone without a name'] : [];
  });

  return {
    totalUsd: recordedUsd + (gapUsd ?? 0),
    unattributedUsd: gapUsd === null && unknownUsd === 0 ? null : (gapUsd ?? 0) + unknownUsd,
    people: ranked(people),
    tasks: ranked(tasks),
    recordingSince: !began || began > since ? (began ?? now) : null,
    joined,
    notes,
  };
}

export function renderSpendReport(report: SpendReport, timezone: string, now = new Date()): string {
  const { totalUsd, people, tasks, recordingSince, joined, notes } = report;
  const unattributed = report.unattributedUsd ?? 0;
  const lines: string[] = [];
  if (totalUsd === 0) lines.push('Sunny spent nothing on models in the last 24 hours.');
  else lines.push(`Sunny spent ${dollars(totalUsd)} on models in the last 24 hours.`);

  if (recordingSince) {
    const hours = Math.floor((now.getTime() - recordingSince.getTime()) / HOUR_MS);
    const at = recordingSince.toLocaleString('en-US', {
      timeZone: timezone,
      weekday: 'short',
      hour: 'numeric',
      minute: '2-digit',
    });
    lines.push(
      `Partial: recording began ${at}, ${hours < 1 ? 'less than an hour' : hours === 1 ? '1 hour' : `${hours} hours`} ago.`,
    );
  }

  if (people.length > 0 || unattributed >= CENT) {
    lines.push('', 'By person');
    for (const p of people.slice(0, TOP_PEOPLE)) lines.push(`${p.name}: ${dollars(p.usd)}`);
    const rest = people.slice(TOP_PEOPLE);
    if (rest.length > 0) {
      const usd = rest.reduce((n, p) => n + p.usd, 0);
      lines.push(`${rest.length} more: ${dollars(usd)}`);
    }
    if (unattributed >= CENT) lines.push(`Unattributed: ${dollars(unattributed)}`);
  }
  if (tasks.length > 0) {
    lines.push('', 'Top tasks');
    tasks
      .slice(0, TOP_TASKS)
      .forEach((t, i) => lines.push(`${i + 1}. ${t.name}: ${dollars(t.usd)}`));
  }
  if (joined.length > 0) lines.push('', `Signed up: ${joined.join(', ')}`);
  if (notes.length > 0) lines.push('', ...notes);
  return lines.join('\n');
}

/** `sunny spend report`: bring the figures up to date, then print the message. */
export async function spendReport(db: Db, config: SunnyConfig): Promise<string> {
  await priceUnpricedCalls(db);
  await takeReading(db);
  const now = new Date();
  const report = await buildSpendReport(db, config, now);
  const boxes = await dailyBoxesLine(config.runtimeDir, (id) => {
    const account = accountsOf(config).byId(id);
    return (account && plainLabel(spendPerson(account).name)) || 'Someone';
  });
  if (boxes) report.notes.push(boxes);
  return renderSpendReport(report, config.timezone, now);
}
