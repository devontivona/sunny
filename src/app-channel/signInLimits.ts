import { createHmac } from 'node:crypto';
import { isIP } from 'node:net';
import { sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';

/**
 * How often anyone may ask for or try a sign-in code. Kept in Postgres so a restart doesn't reset
 * it, and counted in single statements so simultaneous requests can't slip past. Numbers are stored
 * only as keyed hashes, and rows go once their window ends.
 */

const MINUTE = 60;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Each is [how many, in how many seconds]. */
export const LIMITS = {
  /** Texts to one number. */
  textsPerNumber: [
    [3, 10 * MINUTE],
    [8, DAY],
  ],
  /** Texts asked for from one address. Friends can share one, so this is looser. */
  textsPerIp: [
    [10, HOUR],
    [25, DAY],
  ],
  /** Texts to everyone. This caps what an attack can cost. */
  textsOverall: [
    [25, HOUR],
    [75, DAY],
  ],
  /** Codes tried from one address. */
  triesPerIp: [
    [30, HOUR],
    [100, DAY],
  ],
} as const;

/** Wrong codes before a new one is needed. Twilio's own limit is the same. */
export const TRIES_PER_CODE = 5;
/** How long Twilio keeps a code. */
const CODE_SECONDS = 10 * MINUTE;

export class SignInLimits {
  constructor(
    private readonly db: Db,
    private readonly secret: string,
  ) {}

  /**
   * Count one more. Returns null if that is allowed, or how many seconds until it is. Call the
   * narrowest limit first: one person's refused requests then never use up everyone's.
   */
  async hit(limit: keyof typeof LIMITS, who = ''): Promise<number | null> {
    for (const [max, seconds] of LIMITS[limit]) {
      const key = `${limit}:${seconds}:${who && this.hash(who)}`;
      const { rows } = await this.db.execute<{ count: number; wait: number }>(sql`
        insert into sign_in_limits as l (key, count, resets_at)
        values (${key}, 1, now() + make_interval(secs => ${seconds}))
        on conflict (key) do update set
          count = case when l.resets_at <= now() then 1 else l.count + 1 end,
          resets_at = case when l.resets_at <= now() then excluded.resets_at else l.resets_at end
        returning count, ceil(extract(epoch from resets_at - now()))::int as wait`);
      if (rows[0]!.count > max) return Math.max(rows[0]!.wait, 1);
    }
    return null;
  }

  /**
   * Note that a code is on its way to this number. A resend is the same code at Twilio, so it keeps
   * the tries already used. Returns the seconds to wait if they are used up.
   */
  async openCode(phone: string): Promise<number | null> {
    const { rows } = await this.db.execute(sql`
      insert into sign_in_limits as l (key, count, resets_at)
      values (${this.codeKey(phone)}, 0, now() + make_interval(secs => ${CODE_SECONDS}))
      on conflict (key) do update set
        count = case when l.resets_at <= now() then 0 else l.count end,
        resets_at = excluded.resets_at
      where l.resets_at <= now() or l.count < ${TRIES_PER_CODE}
      returning key`);
    return rows.length ? null : await this.codeWait(phone);
  }

  /** Use up one try, before asking Twilio. */
  async tryCode(
    phone: string,
  ): Promise<
    { state: 'ok'; last: boolean } | { state: 'none' } | { state: 'spent'; wait: number }
  > {
    const { rows } = await this.db.execute<{ count: number }>(sql`
      update sign_in_limits set count = count + 1
      where key = ${this.codeKey(phone)} and resets_at > now() and count < ${TRIES_PER_CODE}
      returning count`);
    if (rows[0]) return { state: 'ok', last: rows[0].count >= TRIES_PER_CODE };
    const wait = await this.codeWait(phone);
    return wait === null ? { state: 'none' } : { state: 'spent', wait };
  }

  /** Spend a code that was right. True for exactly one caller, however many race. */
  async closeCode(phone: string): Promise<boolean> {
    const { rows } = await this.db.execute(
      sql`delete from sign_in_limits where key = ${this.codeKey(phone)} returning key`,
    );
    return rows.length > 0;
  }

  /** Drop finished windows. */
  async prune(): Promise<void> {
    await this.db.execute(sql`
      delete from sign_in_limits where key in (
        select key from sign_in_limits where resets_at <= now() limit 500 for update skip locked)`);
  }

  /** Seconds until this number's current code is forgotten, or null if it has none. */
  private async codeWait(phone: string): Promise<number | null> {
    const { rows } = await this.db.execute<{ wait: number }>(sql`
      select ceil(extract(epoch from resets_at - now()))::int as wait from sign_in_limits
      where key = ${this.codeKey(phone)} and resets_at > now()`);
    return rows[0] ? Math.max(rows[0].wait, 1) : null;
  }

  private codeKey(phone: string): string {
    return `code:${this.hash(phone)}`;
  }

  private hash(value: string): string {
    return createHmac('sha256', `${this.secret}:sign-in-limits`).update(value).digest('base64url');
  }
}

/**
 * The address to count against. One household or phone holds a whole IPv6 /64 and can use any
 * address in it, so those count as one.
 */
export function ipBucket(ip: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)?.[1];
  if (mapped) return mapped;
  if (isIP(ip) !== 6) return isIP(ip) ? ip : 'unknown';
  const [head = '', tail] = new URL(`http://[${ip.replace(/%.*$/, '')}]`).hostname
    .slice(1, -1)
    .split('::');
  const start = head ? head.split(':') : [];
  const end = tail ? tail.split(':') : [];
  const gap = tail === undefined ? 0 : 8 - start.length - end.length;
  return `${[...start, ...Array<string>(gap).fill('0'), ...end].slice(0, 4).join(':')}::/64`;
}
