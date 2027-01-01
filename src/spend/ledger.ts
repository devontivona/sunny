import { and, asc, eq, gte, isNotNull, isNull, lt } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { modelCalls, spendReadings } from '../db/schema.js';
import { logger } from '../logger.js';
import { setSpendSink, type SpendRecord } from './record.js';

const log = logger('spend');

const OPENROUTER_API = 'https://openrouter.ai/api/v1';
const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
/** Well past the report's week of comparison. */
const KEEP_MS = 90 * DAY_MS;
const REQUEST_TIMEOUT_MS = 10_000;
/** OpenRouter writes a call's record a few seconds after the call. */
const PRICEABLE_AFTER_MS = 30_000;
/** After this, a call OpenRouter still has no cost for is left as unknown. */
const PRICEABLE_FOR_MS = 2 * DAY_MS;
const PRICE_BATCH = 500;
const PRICE_CONCURRENCY = 5;
/** The daily report waits for this, so a slow OpenRouter must not hold it up. */
const PRICE_BUDGET_MS = 60_000;

async function openrouterGet(path: string): Promise<Record<string, unknown> | null> {
  const res = await fetch(`${OPENROUTER_API}${path}`, {
    headers: { authorization: `Bearer ${process.env.OPENROUTER_API_KEY}` },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`OpenRouter answered ${res.status}`);
  return ((await res.json()) as { data?: Record<string, unknown> }).data ?? null;
}

export async function insertCall(db: Db, { source, ...call }: SpendRecord): Promise<void> {
  await db.insert(modelCalls).values({ ...call, ...source });
}

/** Look up what calls that ended without a cost were billed. Returns how many it priced. */
export async function priceUnpricedCalls(db: Db, now = new Date()): Promise<number> {
  const rows = await db
    .select({ id: modelCalls.id, generationId: modelCalls.generationId })
    .from(modelCalls)
    .where(
      and(
        isNull(modelCalls.costUsd),
        isNotNull(modelCalls.generationId),
        gte(modelCalls.at, new Date(now.getTime() - PRICEABLE_FOR_MS)),
        lt(modelCalls.at, new Date(now.getTime() - PRICEABLE_AFTER_MS)),
      ),
    )
    .orderBy(asc(modelCalls.at))
    .limit(PRICE_BATCH);
  let priced = 0;
  const deadline = Date.now() + PRICE_BUDGET_MS;
  const work = rows.values();
  const worker = async () => {
    for (const row of work) {
      if (Date.now() > deadline) return;
      try {
        const id = encodeURIComponent(row.generationId!);
        const cost = (await openrouterGet(`/generation?id=${id}`))?.total_cost;
        if (typeof cost !== 'number') continue;
        await db.update(modelCalls).set({ costUsd: cost }).where(eq(modelCalls.id, row.id));
        priced += 1;
      } catch (err) {
        log.debug('could not price a call', { id: row.id, err: String(err) });
      }
    }
  };
  await Promise.all(Array.from({ length: PRICE_CONCURRENCY }, worker));
  return priced;
}

/**
 * Save OpenRouter's running total for our key. We use the lifetime total, not `usage_daily`, which
 * restarts at midnight UTC and so can't be compared with a rolling 24 hours.
 */
export async function takeReading(db: Db, now = new Date()): Promise<number | null> {
  try {
    const total = (await openrouterGet('/key'))?.usage;
    if (typeof total !== 'number') return null;
    await db.insert(spendReadings).values({ at: now, totalUsd: total }).onConflictDoNothing();
    return total;
  } catch (err) {
    log.warn('could not read the OpenRouter total', { err: String(err) });
    return null;
  }
}

async function prune(db: Db, now: Date): Promise<void> {
  const before = new Date(now.getTime() - KEEP_MS);
  await db.delete(modelCalls).where(lt(modelCalls.at, before));
  await db.delete(spendReadings).where(lt(spendReadings.at, before));
}

/** Start recording, and take a reading now and every hour. */
export function startSpendTracking(db: Db): void {
  setSpendSink((record) => {
    insertCall(db, record).catch((err) =>
      log.warn('could not record a call’s cost', { err: String(err) }),
    );
  });
  const tick = async () => {
    try {
      await takeReading(db);
      await priceUnpricedCalls(db);
      await prune(db, new Date());
    } catch (err) {
      log.warn('spend upkeep failed', { err: String(err) });
    }
  };
  void tick();
  setInterval(() => void tick(), HOUR_MS).unref();
}
