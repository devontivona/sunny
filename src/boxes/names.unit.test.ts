import { describe, expect, it } from 'vitest';
import { checkName, isReserved, isValidName } from './names.js';

const free = () => false;

describe('app names', () => {
  it('takes one plain label of 3 to 40', () => {
    for (const ok of ['abc', 'lunch-2', 'a'.repeat(40), '123']) expect(isValidName(ok)).toBe(true);
    for (const bad of [
      'ab',
      'a'.repeat(41),
      '-abc',
      'abc-',
      'a.b',
      'A-b',
      'a_b',
      'xn--80ak6aa92e',
      '',
    ]) {
      expect([bad, isValidName(bad)]).toEqual([bad, false]);
    }
  });

  it('keeps back names that look like Sunny or like infrastructure', () => {
    for (const name of ['www', 'api', 'login', 'sunny', 'my-sunny', 'sunny-login', 'mail']) {
      expect([name, isReserved(name)]).toEqual([name, true]);
    }
    expect(isReserved('sunnyside')).toBe(false);
  });

  it('suggests one that is free', () => {
    expect(() => checkName('lunch', free)).not.toThrow();
    expect(() => checkName("Ann's Lunch!", free)).toThrow('"anns-lunch" is free');
    expect(() => checkName('lunch', (n) => n === 'lunch')).toThrow('"my-lunch" is free');
    expect(() => checkName('lunch', (n) => /^(my-)?lunch(-2)?$/.test(n))).toThrow(
      '"lunch-3" is free',
    );
    expect(() => checkName('!!', free)).toThrow('Try another');
  });
});
