import { logger } from '../logger.js';

/**
 * Sends and checks sign-in codes with Twilio Verify, which makes up the code, texts it and expires
 * it after ten minutes. Nothing here logs a number or a code: Twilio's error messages can contain
 * the number, so only its error codes are logged.
 */

const log = logger('twilio');
const TIMEOUT_MS = 10_000;

export interface TwilioConfig {
  accountSid: string;
  authToken: string;
  serviceSid: string;
}

/** Null unless all three variables are set. */
export function loadTwilioConfig(env: NodeJS.ProcessEnv = process.env): TwilioConfig | null {
  const accountSid = env.TWILIO_ACCOUNT_SID?.trim();
  const authToken = env.TWILIO_AUTH_TOKEN?.trim();
  const serviceSid = env.TWILIO_VERIFY_SERVICE_SID?.trim();
  return accountSid && authToken && serviceSid ? { accountSid, authToken, serviceSid } : null;
}

export type SendOutcome = 'sent' | 'cannot_text' | 'too_many' | 'down';
export type CheckOutcome = 'approved' | 'wrong' | 'expired' | 'too_many' | 'down';

const INVALID_PARAMETER = 60200;
/** Bad number, landline, opted out, or somewhere the Twilio account won't text. */
const CANNOT_TEXT = new Set([
  21211,
  21408,
  21610,
  21614,
  INVALID_PARAMETER,
  60205,
  60220,
  60238,
  60410,
  60605,
]);
/** Too many checks, sends or simultaneous requests for this number. */
const TOO_MANY = new Set([60202, 60203, 60212]);

export async function sendCode(config: TwilioConfig, phone: string): Promise<SendOutcome> {
  const res = await post(config, 'Verifications', { To: phone, Channel: 'sms' });
  if (!res) return 'down';
  if (res.ok) return 'sent';
  if (CANNOT_TEXT.has(res.code)) return 'cannot_text';
  return TOO_MANY.has(res.code) ? 'too_many' : 'down';
}

export async function checkCode(
  config: TwilioConfig,
  phone: string,
  code: string,
): Promise<CheckOutcome> {
  const res = await post(config, 'VerificationCheck', { To: phone, Code: code });
  if (!res) return 'down';
  if (res.ok) {
    if (res.status === 'approved') return 'approved';
    if (res.status === 'pending') return 'wrong';
    return res.status === 'max_attempts_reached' ? 'too_many' : 'expired';
  }
  // Twilio forgets a code once it expires, is used, or has been tried too often, and doesn't say which.
  // We count tries ourselves and stop at the same number, so by here it is one of the first two.
  if (res.http === 404) return 'expired';
  if (res.code === INVALID_PARAMETER) return 'wrong';
  return TOO_MANY.has(res.code) ? 'too_many' : 'down';
}

interface Reply {
  ok: boolean;
  http: number;
  /** Twilio's error code, or 0. */
  code: number;
  status: string;
}

async function post(
  config: TwilioConfig,
  resource: 'Verifications' | 'VerificationCheck',
  form: Record<string, string>,
): Promise<Reply | null> {
  try {
    const res = await fetch(
      `https://verify.twilio.com/v2/Services/${encodeURIComponent(config.serviceSid)}/${resource}`,
      {
        method: 'POST',
        headers: {
          authorization: `Basic ${Buffer.from(`${config.accountSid}:${config.authToken}`).toString('base64')}`,
        },
        body: new URLSearchParams(form),
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      },
    );
    const body = (await res.json().catch(() => null)) as {
      code?: unknown;
      status?: unknown;
    } | null;
    const reply = {
      ok: res.ok && body !== null,
      http: res.status,
      code: Number(body?.code) || 0,
      status: String(body?.status ?? ''),
    };
    if (!reply.ok) log.warn('twilio refused', { resource, http: reply.http, code: reply.code });
    return reply;
  } catch (err) {
    log.error('twilio unreachable', { resource, err: err instanceof Error ? err.name : 'unknown' });
    return null;
  }
}
