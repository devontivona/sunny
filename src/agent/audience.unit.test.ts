import { describe, expect, it } from 'vitest';
import {
  attenuate,
  authorityForToolset,
  HOST_GRANTS,
  isAuthoritySubset,
  authorityNow,
  GROUP_AUTHORITY,
  MEMBER_AUTHORITY,
  OWNER_AUTHORITY,
  READONLY_GRANTS,
  scheduleAudience,
} from './audience.js';

describe('scheduleAudience', () => {
  it('an explicit person: audience wins over the creating thread (cross-person, #4)', () => {
    // Devon creates a schedule in HIS thread FOR Kate — it must resolve to Kate, not his thread.
    const a = scheduleAudience({
      threadId: 'sendblue:x:devon',
      audience: 'person:Kate',
    });
    expect(a).toEqual({ kind: 'agent', mailbox: { by: 'person', person: 'Kate' } });
  });

  it("a null audience means the creating thread's AGENT (the common per-person case)", () => {
    // The retired output_target flag was backfilled into the audience encoding by
    // migration 0013 — a null audience has exactly one meaning now.
    expect(scheduleAudience({ threadId: 'sendblue:x:kate', audience: null })).toEqual({
      kind: 'agent',
      mailbox: { by: 'thread', threadId: 'sendblue:x:kate' },
    });
  });

  it("stored 'nobody' and its legacy spelling 'household' both parse to nobody", () => {
    for (const stored of ['nobody', 'household']) {
      expect(scheduleAudience({ threadId: 't', audience: stored })).toEqual({ kind: 'nobody' });
    }
  });
});

describe('authority attenuation', () => {
  it('isAuthoritySubset is set inclusion', () => {
    expect(isAuthoritySubset(['file_read'], OWNER_AUTHORITY)).toBe(true);
    expect(isAuthoritySubset(['bash', 'file_read'], ['file_read'])).toBe(false);
  });

  it('authorityForToolset maps presets to grant bundles (host is the default)', () => {
    expect(authorityForToolset('host')).toEqual(HOST_GRANTS);
    expect(authorityForToolset('readonly')).toEqual(READONLY_GRANTS);
    expect(authorityForToolset(undefined)).toEqual(HOST_GRANTS);
  });

  it('readonly holds only read-side grants; host adds mutation + the registries', () => {
    expect(READONLY_GRANTS).toEqual(['file_read', 'memory_read', 'runs_read']);
    for (const g of ['bash', 'file_write', 'memory_write', 'credentials', 'mcp', 'web']) {
      expect(READONLY_GRANTS).not.toContain(g);
      expect(HOST_GRANTS).toContain(g);
    }
  });

  it('a preset asked for by a member keeps only what a member has', () => {
    expect(attenuate(HOST_GRANTS, MEMBER_AUTHORITY)).toEqual([
      'file_read',
      'memory_read',
      'runs_read',
      'bash',
      'file_write',
      'memory_write',
      'mcp',
      'web',
    ]);
    expect(attenuate(HOST_GRANTS, OWNER_AUTHORITY)).toEqual(HOST_GRANTS);
  });

  it('a member has their sandbox and their own MCP servers, and no credentials or subagents', () => {
    expect([...MEMBER_AUTHORITY].sort()).toEqual([
      'bash',
      'file_read',
      'file_write',
      'mcp', // servers of their own, on the public internet only
      'memory_read',
      'memory_write',
      'runs_read',
      'schedule',
      'web',
    ]);
    expect(GROUP_AUTHORITY).toEqual(['memory_read', 'memory_write']);
  });

  it('stored grants are cut to the role the account has now', () => {
    const as = (role: 'owner' | 'member') => ({
      id: 'x',
      name: null,
      role,
      timezone: 'UTC',
      identities: [],
    });
    const stored = [...HOST_GRANTS, 'schedule', 'delegate', 'dream'];
    expect(authorityNow(stored, as('owner'))).toEqual(HOST_GRANTS);
    expect(authorityNow(stored, as('member'))).toEqual(attenuate(HOST_GRANTS, MEMBER_AUTHORITY));
    // Only what ships with the code may dream.
    expect(authorityNow(['dream'], as('member'), true)).toEqual(['dream']);
  });
});
