import { describe, expect, it } from 'vitest';
import { normalize } from '../gateway/auth.js';
import { parsePhone } from './people.js';
import { canText } from './smsCountries.js';

const DEFAULT = ['US', 'CA'];

describe('canText', () => {
  it.each(['+12125550123', '+14165550123', '+15205550123', '+19175550123'])('texts %s', (phone) =>
    expect(canText(phone, DEFAULT)).toBe(true),
  );

  it.each([
    ['+18765550123', 'Jamaica'],
    ['+18095550123', 'Dominican Republic'],
    ['+17875550123', 'Puerto Rico'],
    ['+19005550123', 'premium'],
    ['+18005550123', 'toll-free'],
    ['+15005550123', 'personal numbers'],
    ['+15555550123', 'made up'],
    ['+19115550123', 'emergency'],
    ['+11235550123', 'no such area'],
    ['+12121550123', 'no such exchange'],
    ['+1212555012', 'too short'],
    ['+121255501234', 'too long'],
    ['+447700900123', 'UK'],
    ['+8821612345678', 'satellite'],
    ['+252612345678', 'Somalia'],
  ])('refuses %s (%s)', (phone) => expect(canText(phone, DEFAULT)).toBe(false));

  it('follows the configured list', () => {
    expect(canText('+447700900123', ['US', 'gb'])).toBe(true);
    expect(canText('+447000900123', ['GB'])).toBe(false); // 070 is a premium range
    expect(canText('+4407700900123', ['GB'])).toBe(false); // the same phone written another way
    expect(canText('+5215512345678', ['MX'])).toBe(false); // the same, in Mexico's old style
    expect(canText('+12125550123', ['GB'])).toBe(false);
    expect(canText('+18765550123', ['US', 'JM'])).toBe(true);
    expect(canText('+12125550123', [])).toBe(false);
    expect(canText('+12125550123', ['ZZ'])).toBe(false);
  });
});

describe('one phone, one spelling', () => {
  it.each([
    '2125550123',
    '(212) 555-0123',
    '1 212 555 0123',
    '+1 (212) 555-0123',
    ' +12125550123 ',
  ])('%s', (typed) => {
    expect(parsePhone(typed)).toBe('+12125550123');
    expect(normalize(parsePhone(typed)!)).toBe('+12125550123');
  });
});
