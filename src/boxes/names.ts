import { BoxesError } from './api.js';

/** One label under our domain. Anything that could pass for part of Sunny, or that software treats
 *  as special, is kept back. */
const RESERVED = new Set(
  (
    'www api app apps admin administrator mail email smtp imap pop mx ns ns1 ns2 dns login logout signin ' +
    'signup sign-in sign-up register auth oauth sso account accounts sunny snny dashboard status health ' +
    'help support security secure billing pay payment payments wallet bank verify verification password ' +
    'reset test dev staging prod production internal local localhost proxy tunnel gateway webhook webhooks ' +
    'static assets cdn media files download downloads docs blog about legal privacy terms abuse postmaster ' +
    'hostmaster webmaster root system server ftp ssh vpn git autodiscover autoconfig wpad isatap devon kate'
  ).split(' '),
);

const VALID = /^[a-z0-9](?:[a-z0-9-]{1,38})[a-z0-9]$/;

/** The nearest allowed name to what was asked for, or ''. */
export function tidyName(name: string): string {
  return name
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[\u0300-\u036f'’]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, 40)
    .replace(/^-+|-+$/g, '');
}

/** Punycode labels can look like another name entirely. */
export const isValidName = (name: string): boolean => VALID.test(name) && !/^..--/.test(name);

export const isReserved = (name: string): boolean =>
  RESERVED.has(name) || /(^|-)(sunny|snny)(-|$)/.test(name);

/** Refuses a name that can't be used, with one that can be where there is one. */
export function checkName(name: string, isTaken: (name: string) => boolean): void {
  if (isValidName(name) && !isReserved(name) && !isTaken(name)) return;
  const base = tidyName(name);
  const tries = [base, `my-${base}`, ...[2, 3, 4, 5, 6, 7, 8, 9].map((n) => `${base}-${n}`)];
  const free = tries.find((t) => isValidName(t) && !isReserved(t) && !isTaken(t));
  const why = !isValidName(name)
    ? 'A name needs 3 to 40 lowercase letters, numbers or hyphens'
    : `"${name}" is taken`;
  throw new BoxesError('refused', `${why}. ${free ? `"${free}" is free.` : 'Try another.'}`);
}
