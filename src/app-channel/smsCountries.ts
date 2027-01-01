import { logger } from '../logger.js';

/**
 * Which phone numbers Sunny will text a sign-in code to. Anyone can ask for a code, and fraudsters
 * make money by having one sent to an expensive number they own, so only mobile numbers in the
 * countries listed in config (`smsCountries`) are accepted.
 */

const log = logger('sign-in');

/** The mobile numbers of each country Sunny knows, as E.164. Precise enough that one phone can't be
 *  written two ways (no trunk zeros), and that premium and personal-number ranges are left out. */
const MOBILE: Record<string, RegExp> = {
  AU: /^\+614\d{8}$/,
  BR: /^\+55[1-9]\d9\d{8}$/,
  CH: /^\+417[5-9]\d{7}$/,
  DE: /^\+491[567]\d{8,9}$/,
  ES: /^\+34[67]\d{8}$/,
  FR: /^\+33[67]\d{8}$/,
  GB: /^\+447[1-57-9]\d{8}$/,
  IE: /^\+3538[35-9]\d{7}$/,
  IN: /^\+91[6-9]\d{9}$/,
  IT: /^\+393\d{8,9}$/,
  JP: /^\+81[789]0\d{8}$/,
  MX: /^\+52[1-9]\d{9}$/,
  NL: /^\+316\d{8}$/,
  NZ: /^\+642\d{7,9}$/,
  PT: /^\+3519\d{8}$/,
  SE: /^\+467\d{8}$/,
};

/** The US and Canada share +1 with these places, which cost far more to text. */
const PLUS_ONE_ELSEWHERE: Record<string, string[]> = {
  AG: ['268'],
  AI: ['264'],
  AS: ['684'],
  BB: ['246'],
  BM: ['441'],
  BS: ['242'],
  DM: ['767'],
  DO: ['809', '829', '849'],
  GD: ['473'],
  GU: ['671'],
  JM: ['658', '876'],
  KN: ['869'],
  KY: ['345'],
  LC: ['758'],
  MP: ['670'],
  MS: ['664'],
  PR: ['787', '939'],
  SX: ['721'],
  TC: ['649'],
  TT: ['868'],
  VC: ['784'],
  VG: ['284'],
  VI: ['340'],
};

/** Toll-free, premium, personal and unassigned codes: nobody's mobile. */
const NOT_A_PLACE =
  /^(?:[2-9]11|[2-9]9\d|[2-9]00|37\d|96\d|52[1-9]|5(33|44|55|66|77|88)|6(22|33|44|55|77|88)|710|8(22|33|44|55|66|77|88))$/;

/** Whether an E.164 number is one Sunny may text. */
export function canText(phone: string, countries: readonly string[]): boolean {
  const allowed = countries.map((c) => c.trim().toUpperCase());
  const unknown = allowed.filter(
    (c) => c !== 'US' && c !== 'CA' && !MOBILE[c] && !PLUS_ONE_ELSEWHERE[c],
  );
  if (unknown.length) log.warn('smsCountries has countries Sunny does not know', { unknown });

  const area = /^\+1([2-9]\d\d)[2-9]\d{6}$/.exec(phone)?.[1];
  if (area) {
    if (NOT_A_PLACE.test(area)) return false;
    const elsewhere = Object.keys(PLUS_ONE_ELSEWHERE).find((c) =>
      PLUS_ONE_ELSEWHERE[c]!.includes(area),
    );
    // US and Canadian numbers cost the same and are not worth a list of every area code.
    return elsewhere
      ? allowed.includes(elsewhere)
      : allowed.includes('US') || allowed.includes('CA');
  }
  return allowed.some((c) => MOBILE[c]?.test(phone) ?? false);
}
