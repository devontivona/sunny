import { describe, expect, it } from 'vitest';
import { triggerForThread } from './threadId.js';

describe('triggerForThread', () => {
  it('maps the transport prefix to the inbound channel', () => {
    expect(triggerForThread('sendblue:abc:def')).toBe('imessage');
    expect(triggerForThread('sendblue:abc:g:grp')).toBe('imessage');
    expect(triggerForThread('slack:D012:1700000000.000100')).toBe('slack');
    expect(triggerForThread('loopback:test-1')).toBe('loopback');
    expect(triggerForThread('app:dm:owner')).toBe('app');
    expect(triggerForThread('schedule:abc')).toBe('unknown');
  });
});
