import { deleteCookie, getCookie, setCookie, type H3Event } from 'nitro/h3';
import type { AccessRequestRow, DashboardSessionRow } from '../../db/schema.js';
import { isLocalHttp } from '../../net/guard.js';
import type { DashboardConfig } from '../config.js';
import { signSession, verifySession } from './session.js';
import type { AuthStore } from './store.js';

/**
 * The dashboard's two cookies. `__Host-` makes a browser refuse one that another `*.snny.ai` page set
 * for the whole domain. Browsers want https for it, so on http://localhost the plain name stays.
 *
 * The plain names were used everywhere before 2027-01. One found over https is honored, sent back
 * under the new name, and removed. Sessions last a week, so that can go once a week has passed.
 */
export const SESSION_COOKIE = 'dash_session';
export const PENDING_COOKIE = 'dash_pending';
type Name = typeof SESSION_COOKIE | typeof PENDING_COOKIE;

const STARTED_AT = Date.now();

const options = (event: H3Event) => ({
  httpOnly: true,
  sameSite: 'lax' as const,
  secure: !isLocalHttp(event.req),
  path: '/',
});
const nameFor = (event: H3Event, name: Name) => (isLocalHttp(event.req) ? name : `__Host-${name}`);

export function writeCookie(event: H3Event, name: Name, value: string, expiresAt: Date): void {
  const maxAge = Math.max(0, Math.floor((expiresAt.getTime() - Date.now()) / 1000));
  setCookie(event, nameFor(event, name), value, { ...options(event), maxAge });
}

/**
 * Remove it under both names, where the browser has it or was just given it. Only then: a poll that
 * loses the race with the one that signed in must not undo it.
 */
export function clearCookie(event: H3Event, name: Name): void {
  const given = event.res.headers.getSetCookie();
  for (const n of new Set([nameFor(event, name), name]))
    if (getCookie(event, n) !== undefined || given.some((c) => c.startsWith(`${n}=`)))
      // A browser ignores the removal of a `__Host-` cookie that isn't `secure`.
      deleteCookie(event, n, options(event));
}

/** The signed-in session this request carries, if it is still good. */
export async function findSession(
  event: H3Event,
  cfg: DashboardConfig,
  auth: AuthStore,
): Promise<DashboardSessionRow | null> {
  const secret = cfg.sessionSecret;
  if (!secret) return null;
  const name = nameFor(event, SESSION_COOKIE);
  for (const n of new Set([name, SESSION_COOKIE])) {
    const id = verifySession(getCookie(event, n) ?? '', secret);
    const session = id && (await auth.getValidSession(id));
    if (!session) continue;
    if (n !== name) {
      clearCookie(event, SESSION_COOKIE);
      writeCookie(event, SESSION_COOKIE, signSession(session.id, secret), session.expiresAt);
    }
    return session;
  }
  return null;
}

/** The request for access this browser is waiting on, whatever its state. */
export async function findPending(
  event: H3Event,
  auth: AuthStore,
): Promise<AccessRequestRow | null> {
  const name = nameFor(event, PENDING_COOKIE);
  const current = getCookie(event, name);
  if (current) return await auth.getDashboardRequest(current);
  const old = getCookie(event, PENDING_COOKIE);
  const row = old ? await auth.getDashboardRequest(old) : null;
  // An app can still plant the old name, with a request of its own for the owner to approve. Only
  // requests from before this version was running can really have used it.
  if (!row || row.createdAt.getTime() >= STARTED_AT) return null;
  clearCookie(event, PENDING_COOKIE);
  writeCookie(event, PENDING_COOKIE, row.id, row.expiresAt);
  return row;
}
