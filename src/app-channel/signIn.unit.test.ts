import { describe, expect, it } from 'vitest';
import { ianaTimezone } from './signIn.js';
import { ipBucket } from './signInLimits.js';

describe('ipBucket', () => {
  it('counts a whole IPv6 /64 as one address', () => {
    expect(ipBucket('2001:db8:1:2:3:4:5:6')).toBe('2001:db8:1:2::/64');
    expect(ipBucket('2001:db8:1:2::9')).toBe('2001:db8:1:2::/64');
    expect(ipBucket('2001:0DB8:0001:0002::')).toBe('2001:db8:1:2::/64');
    expect(ipBucket('2001:db8:1:3::9')).toBe('2001:db8:1:3::/64');
    expect(ipBucket('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(ipBucket('::1')).toBe('0:0:0:0::/64');
    expect(ipBucket('fe80::1%eth0')).toBe('fe80:0:0:0::/64');
  });
  it('keeps IPv4 apart, and lumps nonsense together', () => {
    expect(ipBucket('203.0.113.7')).toBe('203.0.113.7');
    expect(ipBucket('::ffff:203.0.113.7')).toBe('203.0.113.7');
    expect(ipBucket('made up')).toBe('unknown');
    expect(ipBucket('')).toBe('unknown');
  });
});

describe('ianaTimezone', () => {
  it('takes names, not offsets or anything else', () => {
    expect(ianaTimezone('Europe/Paris')).toBe('Europe/Paris');
    expect(ianaTimezone('europe/paris')).toBe('Europe/Paris');
    expect(ianaTimezone('UTC')).toBe('UTC');
    for (const bad of ['+01:00', 'Mars/Base', '', 'x'.repeat(500), "UTC'; --", 7, null, undefined])
      expect(ianaTimezone(bad)).toBeUndefined();
  });
});
