import {
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  type KeyObject,
} from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Account } from '../accounts/directory.js';

/**
 * Tells an app someone built with Sunny who opened it. The phone asks for a token when a page calls
 * `window.sunny.getIdentity()`; the app's server checks it against the public key at `/identity/keys`.
 * It is a standard ES256 JWT, so any JWT library can. Anyone can write an app, so a token names the
 * one address it is for, and a page can't use it to be that person anywhere else.
 */

export const IDENTITY_KEYS_PATH = '/identity/keys';
const LASTS_S = 60 * 60;

let cached: { file: string; key: KeyObject } | undefined;

/** Made the first time it is needed. A lost key is replaced: tokens last an hour, and `sub` doesn't
 *  come from it. */
function privateKey(runtimeDir: string): KeyObject {
  const file = join(runtimeDir, 'app-identity-key.pem');
  if (cached?.file === file) return cached.key;
  if (!existsSync(file)) {
    const { privateKey: made } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const pem = made.export({ type: 'pkcs8', format: 'pem' });
    try {
      writeFileSync(file, pem, { mode: 0o600, flag: 'wx' });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
  }
  cached = { file, key: createPrivateKey(readFileSync(file)) };
  return cached.key;
}

function publicJwk(runtimeDir: string) {
  const { kty, crv, x, y } = createPublicKey(privateKey(runtimeDir)).export({ format: 'jwk' });
  const kid = createHash('sha256').update(`${x}.${y}`).digest('base64url').slice(0, 16);
  return { kty, crv, x, y, kid, alg: 'ES256', use: 'sig' };
}

export const identityKeys = (runtimeDir: string) => ({ keys: [publicJwk(runtimeDir)] });

/** The same for one person in every app, and says nothing else about them: an account id can be a
 *  phone number. */
const subject = (accountId: string, secret: string) =>
  `user_${createHmac('sha256', `${secret}:app-identity`).update(accountId).digest('hex').slice(0, 24)}`;

export function identityToken(
  opts: { runtimeDir: string; secret: string; issuer: string },
  account: Pick<Account, 'id' | 'name'>,
  appUrl: string,
  now = Date.now(),
): string {
  const iat = Math.floor(now / 1000);
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const body = [
    part({ alg: 'ES256', typ: 'JWT', kid: publicJwk(opts.runtimeDir).kid }),
    part({
      iss: opts.issuer,
      aud: new URL(appUrl).origin,
      sub: subject(account.id, opts.secret),
      name: account.name,
      iat,
      exp: iat + LASTS_S,
    }),
  ].join('.');
  const signature = sign('sha256', Buffer.from(body), {
    key: privateKey(opts.runtimeDir),
    dsaEncoding: 'ieee-p1363',
  });
  return `${body}.${signature.toString('base64url')}`;
}
