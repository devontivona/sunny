import { createHash } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { signSession, verifySession } from '../dashboard/auth/session.js';
import { AuthStore } from '../dashboard/auth/store.js';
import type { Db } from '../db/client.js';
import { appDevices, type AppDeviceRow } from '../db/schema.js';

/**
 * Device tokens for the Sunny app, and the older way to get one: pairing, which reuses the
 * dashboard's approval handshake (tap a one-time link texted to your number). People now sign in
 * with a texted code (`signIn.ts`). Tokens are signed with keys derived per purpose, so a dashboard
 * cookie can never act as the app, or vice versa.
 */
export class AppAuth {
  private readonly requests: AuthStore;

  constructor(
    private readonly db: Db,
    private readonly secret: string,
  ) {
    this.requests = new AuthStore(db);
  }

  /** Begin pairing as `identity`. `code` appears in both the app and the text, to match them. */
  async begin(
    hint: string,
    identity: string,
  ): Promise<{ pairToken: string; code: string; approvePath: string }> {
    const row = await this.requests.createRequest(hint, identity);
    return {
      pairToken: signSession(row.id, `${this.secret}:app-pair`),
      code: pairCode(row.id),
      approvePath: `/dashboard/api/auth/approve?rid=${row.id}&secret=${encodeURIComponent(row.secret)}`,
    };
  }

  /** Poll a pairing. Once approved, hands out the device token exactly once. */
  async poll(
    pairToken: string,
  ): Promise<{ state: 'pending' | 'expired' } | { state: 'approved'; token: string }> {
    const id = verifySession(pairToken, `${this.secret}:app-pair`);
    const found = id ? await this.requests.getRequest(id) : null;
    const row = found?.appIdentity ? found : null;
    if (row?.status === 'pending' && row.expiresAt.getTime() > Date.now())
      return { state: 'pending' };
    if (!row || row.status !== 'approved' || !(await this.requests.consumeApproved(row.id)))
      return { state: 'expired' };
    return { state: 'approved', token: await this.addDevice(row.deviceHint, row.appIdentity) };
  }

  /** Sign a phone in, returning its token. Only once `identity` is proven to be theirs. */
  async addDevice(deviceHint: string | null, identity: string | null): Promise<string> {
    const [device] = await this.db
      .insert(appDevices)
      .values({ deviceHint, identity, lastSeenAt: new Date() })
      .returning();
    return signSession(device!.id, `${this.secret}:app`);
  }

  /** The paired device behind an `Authorization: Bearer` header, or null. */
  async device(authorization: string | null | undefined): Promise<AppDeviceRow | null> {
    const token = /^Bearer (\S+)$/.exec(authorization ?? '')?.[1];
    const id = token ? verifySession(token, `${this.secret}:app`) : null;
    if (!id) return null;
    const [row] = await this.db
      .select()
      .from(appDevices)
      .where(and(eq(appDevices.id, id), eq(appDevices.revoked, false)));
    return row ?? null;
  }

  async update(id: string, patch: Partial<AppDeviceRow>): Promise<void> {
    await this.db.update(appDevices).set(patch).where(eq(appDevices.id, id));
  }
}

function pairCode(requestId: string): string {
  const n = createHash('sha256').update(`pair:${requestId}`).digest().readUInt32BE(0) % 10_000;
  return String(n).padStart(4, '0');
}
