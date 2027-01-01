import { vi } from 'vitest';

export const TWILIO_ENV = {
  TWILIO_ACCOUNT_SID: 'ACfake-account',
  TWILIO_AUTH_TOKEN: 'fake-auth-token',
  TWILIO_VERIFY_SERVICE_SID: 'VAfake-service',
};

/**
 * Twilio Verify in memory, standing in for global `fetch`. Behaves as documented: a resend is the
 * same code, five checks per code, and a code that was used or expired is a 404. Any other URL
 * throws, so a test can never reach the real service.
 */
export class FakeTwilio {
  /** Every text "sent", in order. */
  readonly texts: { to: string; code: string }[] = [];
  /** Every request made. */
  readonly requests: { resource: string; authorization: string | null }[] = [];
  /** Answer the next requests with this error instead. */
  failWith: { http: number; code: number } | 'network' | null = null;
  /** Approve however often asked, as if two checks raced inside Twilio. */
  neverForget = false;
  private readonly live = new Map<string, { code: string; checks: number }>();
  private made = 0;

  install(): this {
    vi.stubGlobal('fetch', this.fetch);
    return this;
  }

  /** The code last texted to this number. */
  codeFor(to: string): string {
    const text = this.texts.filter((t) => t.to === to).at(-1);
    if (!text) throw new Error(`nothing was texted to ${to}`);
    return text.code;
  }

  expire(to: string): void {
    this.live.delete(to);
  }

  private readonly fetch = async (input: unknown, init?: RequestInit): Promise<Response> => {
    const match =
      /^https:\/\/verify\.twilio\.com\/v2\/Services\/VAfake-service\/(Verifications|VerificationCheck)$/.exec(
        String(input),
      );
    if (!match) throw new Error(`unexpected fetch: ${String(input)}`);
    const form = new URLSearchParams(String(init?.body));
    const to = form.get('To') ?? '';
    this.requests.push({
      resource: match[1]!,
      authorization: new Headers(init?.headers).get('authorization'),
    });
    await new Promise((resolve) => setTimeout(resolve, 1));
    if (this.failWith === 'network') throw new TypeError(`fetch failed for ${to}`);
    if (this.failWith) return error(this.failWith.http, this.failWith.code, to);

    if (match[1] === 'Verifications') {
      const known = this.live.get(to);
      const code = known?.code ?? String(314159 + this.made++ * 1009);
      if (!known) this.live.set(to, { code, checks: 0 });
      this.texts.push({ to, code });
      return Response.json({ status: 'pending', valid: false, to }, { status: 201 });
    }
    const pending = this.live.get(to);
    if (!pending) return error(404, 20404, to);
    if (++pending.checks > 5) return error(429, 60202, to);
    if (form.get('Code') !== pending.code)
      return Response.json({ status: 'pending', valid: false, to });
    if (!this.neverForget) this.live.delete(to);
    return Response.json({ status: 'approved', valid: true, to });
  };
}

/** Twilio's messages quote the number, which is why they must never be logged. */
const error = (http: number, code: number, to: string) =>
  Response.json({ code, message: `Refused: ${to}`, status: http }, { status: http });
