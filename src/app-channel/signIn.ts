import { NoAccountError, signUp } from '../accounts/index.js';
import type { SunnyConfig } from '../config/index.js';
import type { Db } from '../db/client.js';
import { logger } from '../logger.js';
import { AppAuth } from './auth.js';
import { parsePhone } from './people.js';
import { ipBucket, SignInLimits } from './signInLimits.js';
import { canText } from './smsCountries.js';
import { checkCode, loadTwilioConfig, sendCode, type TwilioConfig } from './twilioVerify.js';

/**
 * Signing in and signing up, which are the same thing: prove a phone number is yours with a texted
 * code, and get a token for its account, made on the spot if it has none.
 *
 *   POST auth/start  {phone}                          → {ok}
 *   POST auth/verify {phone, code, device, timezone}  → {token, isNew}
 *
 * These are open to the internet. Until a code is verified nothing here looks at who has an account,
 * so no reply can give that away. `error` is shown to people as it is. The app also goes by the status
 * of auth/verify: 410 the code expired, 429 too many tries, 503 service down, any other 4xx wrong code.
 */

const log = logger('sign-in');
const MAX_BODY_BYTES = 4096;

interface Deps {
  db: Db;
  config: SunnyConfig;
  secret: string;
  /** From `cf-connecting-ip`, which only our Cloudflare edge can set, else the socket. */
  ip: string;
}

/** Answer a sign-in route, or null if it isn't one. */
export async function signInRoute(
  route: string,
  req: Request,
  deps: Deps,
): Promise<Response | null> {
  if (route !== 'POST auth/start' && route !== 'POST auth/verify') return null;
  try {
    const twilio = loadTwilioConfig();
    if (!twilio) return fail(503, 'Sunny can’t text codes yet: Twilio isn’t set up.');
    const body = await readBody(req);
    const phone = typeof body.phone === 'string' ? parsePhone(body.phone.slice(0, 40)) : null;
    if (!phone) return fail(400, 'That doesn’t look like a phone number.');
    if (!canText(phone, deps.config.smsCountries)) return cannotText();
    const limits = new SignInLimits(deps.db, deps.secret);
    return route === 'POST auth/start'
      ? await start(twilio, limits, phone, deps)
      : await verify(twilio, limits, phone, body, deps);
  } catch (err) {
    // A failed query's message lists its parameters, which include the number.
    const cause = err instanceof Error ? (err.cause as { code?: unknown } | undefined) : undefined;
    log.error('sign-in failed', {
      route,
      err: err instanceof Error ? err.name : 'unknown',
      code: typeof cause?.code === 'string' ? cause.code : undefined,
    });
    return fail(503, 'Something went wrong on Sunny’s side. Try again in a few minutes.');
  }
}

async function start(
  twilio: TwilioConfig,
  limits: SignInLimits,
  phone: string,
  { ip }: Deps,
): Promise<Response> {
  await limits.prune();
  const wait =
    (await limits.hit('textsPerIp', ipBucket(ip))) ??
    (await limits.hit('textsPerNumber', phone)) ??
    (await limits.openCode(phone));
  if (wait !== null) return tooMany(wait);
  const busy = await limits.hit('textsOverall');
  if (busy !== null) {
    log.warn('everyone’s limit on sign-in texts was reached', { wait: busy });
    return tooMany(busy, 'Sunny is sending too many codes right now.');
  }

  const outcome = await sendCode(twilio, phone);
  log.info('code requested', { phone: lastTwo(phone), outcome });
  if (outcome === 'sent') return Response.json({ ok: true });
  if (outcome === 'cannot_text') return cannotText();
  return outcome === 'too_many' ? tooMany(600) : down();
}

async function verify(
  twilio: TwilioConfig,
  limits: SignInLimits,
  phone: string,
  body: Record<string, unknown>,
  { db, config, secret, ip }: Deps,
): Promise<Response> {
  const wait = await limits.hit('triesPerIp', ipBucket(ip));
  if (wait !== null) return tooMany(wait);
  const code = String(body.code ?? '').replace(/[\s-]/g, '');
  if (!/^\d{4,10}$/.test(code)) return wrongCode();

  const attempt = await limits.tryCode(phone);
  if (attempt.state === 'none') return expired();
  if (attempt.state === 'spent') return tooMany(attempt.wait);

  const outcome = await checkCode(twilio, phone, code);
  log.info('code checked', { phone: lastTwo(phone), outcome });
  if (outcome === 'wrong') return attempt.last ? tooMany(600) : wrongCode();
  if (outcome === 'too_many') return tooMany(600);
  if (outcome === 'down') return down();
  // Two requests can both hear "approved" for one code; only one gets in.
  if (outcome === 'expired' || !(await limits.closeCode(phone))) return expired();

  // The number is theirs. Nothing else they sent has a say in which account or role this is.
  const signedUp = await signUp(db, config, {
    identity: phone,
    timezone: ianaTimezone(body.timezone),
  }).catch((err: unknown) => {
    if (err instanceof NoAccountError) return null;
    throw err;
  });
  if (!signedUp) return fail(403, 'That number can’t sign in to Sunny.');
  const { account, isNew } = signedUp;
  const token = await new AppAuth(db, secret).addDevice(deviceName(body.device), account.id);
  return Response.json({ token, isNew });
}

/** A time zone by its IANA name, or undefined. `Intl` also takes offsets like "+01:00", which have
 *  no daylight saving, so those don't count. */
export function ianaTimezone(input: unknown): string | undefined {
  if (typeof input !== 'string' || !/^[A-Za-z][\w+/-]{1,63}$/.test(input)) return undefined;
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: input }).resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}

function deviceName(input: unknown): string {
  const name = typeof input === 'string' ? input.replace(/[^\w .,'()-]/g, '').slice(0, 40) : '';
  return name.trim() || 'iPhone';
}

/** The JSON object sent, or an empty one. Stops reading early, since anyone can send anything. */
async function readBody(req: Request): Promise<Record<string, unknown>> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (req.body)
    for await (const chunk of req.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.byteLength;
      if (size > MAX_BODY_BYTES) return {};
      chunks.push(chunk);
    }
  try {
    const body: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const lastTwo = (phone: string) => `…${phone.slice(-2)}`;
const fail = (status: number, error: string) => Response.json({ error }, { status });
const wrongCode = () => fail(400, 'That code isn’t right.');
const expired = () => fail(410, 'That code has expired. Get a new one.');
const cannotText = () => fail(400, 'Sunny can’t text that number.');
const down = () =>
  fail(503, 'Sunny can’t send or check codes right now. Try again in a few minutes.');

function tooMany(seconds: number, why = 'Too many tries.'): Response {
  const minutes = Math.ceil(seconds / 60);
  const hours = Math.ceil(minutes / 60);
  const wait =
    minutes < 60
      ? `${minutes} minute${minutes === 1 ? '' : 's'}`
      : `${hours} hour${hours === 1 ? '' : 's'}`;
  return Response.json(
    { error: `${why} Try again in ${wait}.` },
    { status: 429, headers: { 'retry-after': String(seconds) } },
  );
}
