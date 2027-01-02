import type { Account, AccountRole } from '../accounts/directory.js';

/**
 * A Mailbox names a conversation, two ways (unified-voice-layer, audience collapse):
 *  - byPerson: a LOGICAL reference — someone's own conversation, resolved at delivery time among the
 *    people the reporting run's account can reach. Late-bound, portable across machines and
 *    channel changes; the form standing-schedule files carry.
 *  - byThread: a PHYSICAL reference — a specific conversation log by id. Early-bound; the
 *    only way to name a GROUP thread, a created-here context, or a worker's detached inbox.
 */
export type Mailbox = { by: 'person'; person: string } | { by: 'thread'; threadId: string };

/**
 * Audience — WHO READS a run's final text (unified-voice-layer, audience collapse). One
 * concept for every run profile, three values:
 *
 *  - nobody → no one reads it: the terminal text is recorded in run history only, and no
 *    conversation is woken (silent pipeline/maintenance jobs). The run may still deliberately
 *    fan out via the `message` tool — that is addressed speech, not its terminal lane.
 *  - agent(mailbox) → that mailbox's AGENT reads it: the text is appended to the thread as an
 *    attributed report (`<identity.name> (<identity.kind>): …`) and the thread's conversation
 *    loop is woken to mediate it. The ONLY terminal audience a worker (subagent / scheduled
 *    run) can have; it absorbs the former `parent`, `thread`, and worker-`person` kinds.
 *  - chat(mailbox) → that mailbox's PEOPLE read it: the run participates in the conversation
 *    itself, gateway-delivered. Reserved for conversational turns — spawn surfaces cannot
 *    construct it (the one-speaker rule as a constructibility gate, like authority
 *    attenuation); only the router mints chat runs, in response to something arriving on a
 *    thread.
 *
 * Replaces the four-value `thread | person | parent | household` set (and, before that, the
 * `user | parent | silent` output target). Attribution is NOT part of the audience — it is
 * the reporting run's own identity, passed to the bus alongside the text.
 * Node-free (types + config-only helpers), so workflow code imports it at module scope.
 */
export type Audience =
  | { kind: 'nobody' }
  | { kind: 'agent'; mailbox: Mailbox }
  | { kind: 'chat'; mailbox: Mailbox };

/** A reporting run's identity — stamps its reports (`<name> (<kind>): …`) and carries the
 *  steering handle. Lives on the RunSpec, not in the audience (audience is pure address). */
export interface RunIdentity {
  /** Whose run this is. A `person` mailbox is looked up among the people THIS account can reach. */
  accountId?: string;
  id?: string;
  name: string;
  kind: 'subagent' | 'scheduled';
}

/** One endowable capability (run-audiences D-RA5) — the AUTHORITY axis: what a run may DO.
 *  Each grant maps to a concrete tool bundle (see `grantTools` in `workflows/runShell.ts`):
 *   - file_read     → file_read
 *   - memory_read   → read_topic, recall_history
 *   - runs_read     → list_runs
 *   - bash          → bash (credential injection rides its `credentials` argument)
 *   - file_write    → file_write, file_edit
 *   - memory_write  → memory_write
 *   - credentials   → credential_manage (vault discovery/registration)
 *   - mcp           → mcp_manage + the enabled MCP servers' live tools
 *   - web           → web_search, web_fetch (public internet only)
 *   - dream         → dream_digest, dream_compact, dream_advance (this account's chats only)
 *   - schedule      → schedule_create, cancel_run
 *   - delegate      → delegate_task
 *  How a run SPEAKS (its reply lane, `message` fan-out, send_image) is NOT a grant — it derives
 *  from the run's AUDIENCE (masked by trust for conversations). See README "Capability model". */
export type Grant =
  | 'file_read'
  | 'memory_read'
  | 'runs_read'
  | 'bash'
  | 'file_write'
  | 'memory_write'
  | 'credentials'
  | 'mcp'
  | 'web'
  | 'dream'
  | 'schedule'
  | 'delegate';

/** A run's authority: the set of grants it was endowed (run-audiences D-RA5). A spawned run's
 *  authority MUST be a subset of its creator's (monotone attenuation). String array (not Set)
 *  so it rides in a serializable WDK workflow input. */
export type Authority = string[];

/** True iff `child` ⊆ `parent` by set inclusion — the attenuation invariant checked at spawn. */
export function isAuthoritySubset(child: Authority, parent: Authority): boolean {
  const p = new Set(parent);
  return child.every((g) => p.has(g));
}

/** `requested ∩ parent` — monotone attenuation for PRESET-derived grants: a preset asks for its
 *  full bundle and receives what its parent can actually endow (a member's
 *  schedule keeps memory, web and their sandbox, and loses credentials and MCP). Explicit grant requests use `isAuthoritySubset` + refusal
 *  instead, so a run that NAMED a grant hears "no" rather than silently losing it. */
export function attenuate(requested: Authority, parent: Authority): Authority {
  const p = new Set(parent);
  return requested.filter((g) => p.has(g));
}

/** The read-side preset: inspect without mutating. Safe enough for untrusted-content work, which is
 *  why it has no `web`: a fetched address is a way to send out what the run has read. */
export const READONLY_GRANTS: Authority = ['file_read', 'memory_read', 'runs_read'];

/** The act-side preset: everything readonly has, plus host mutation and the registries. */
export const HOST_GRANTS: Authority = [
  ...READONLY_GRANTS,
  'bash',
  'file_write',
  'memory_write',
  'credentials',
  'mcp',
  'web',
];

/** An owner's private chat: a spawn-derivation ROOT (run-audiences D-RA5). */
export const OWNER_AUTHORITY: Authority = [
  ...READONLY_GRANTS,
  'bash',
  'file_write',
  'memory_write',
  'schedule',
  'delegate',
  'credentials',
  'mcp',
  'web',
];

/** A member's private chat. Nothing here reaches the host, and nothing derived from it can: their shell
 *  and files are in a sandbox of their own (`atWork` in `workflows/runShell.ts` picks by role), and
 *  `mcp` is servers of their own, on the public internet. */
export const MEMBER_AUTHORITY: Authority = [
  'file_read',
  'bash',
  'file_write',
  'memory_read',
  'memory_write',
  'runs_read',
  'schedule',
  'mcp',
  'web',
];

export function authorityOf(role: AccountRole): Authority {
  return role === 'owner' ? OWNER_AUTHORITY : MEMBER_AUTHORITY;
}

/**
 * What a stored run may do NOW: its saved grants, less anything its account's role doesn't allow.
 * Checked when it runs, so a schedule can't outlive a role. `builtin` runs ship with the code, so
 * they also keep the grants no conversation has.
 */
export function authorityNow(stored: Authority, account: Account, builtin = false): Authority {
  return attenuate(stored, [...authorityOf(account.role), ...(builtin ? ['dream'] : [])]).filter(
    (g) => g !== 'schedule' && g !== 'delegate',
  );
}

/** A group turn's root: memory only (no host reach, no spawning; design D5). Owners only. */
export const GROUP_AUTHORITY: Authority = ['memory_read', 'memory_write'];

/** The grants a child's least-privilege toolset preset REQUESTS (run-audiences D-RA5); the
 *  supervisor attenuates them against the parent's authority at spawn. Reporting back to the
 *  parent is inherent (the final text), not a grant. */
export function authorityForToolset(toolset: 'host' | 'readonly' | undefined): Authority {
  return toolset === 'readonly' ? READONLY_GRANTS : HOST_GRANTS;
}

/**
 * THE parser for a stored audience REFERENCE string — the encoding schedule rows and
 * standing-file frontmatter carry: `person:<name-or-identity>` | `nobody` | `thread:<id>`
 * (`household` accepted as the legacy spelling of `nobody`). Refs address WORKERS, so
 * person/thread parse to `agent` mailboxes. Returns null on an unrecognized ref. Every
 * site that reads or validates the encoding goes through this (code-review 2026-07-15:
 * three independent hand-rolled parsers had already diverged).
 */
export function parseAudienceRef(ref: string): Audience | null {
  const a = ref.trim();
  const sep = a.indexOf(':');
  const kind = sep === -1 ? a : a.slice(0, sep);
  const rest = sep === -1 ? '' : a.slice(sep + 1);
  if (kind === 'person' && rest) return { kind: 'agent', mailbox: { by: 'person', person: rest } };
  if (kind === 'nobody' || kind === 'household') return { kind: 'nobody' };
  if (kind === 'thread' && rest)
    return { kind: 'agent', mailbox: { by: 'thread', threadId: rest } };
  return null;
}

/** The canonical serialization of an audience ref (`household` → `nobody`), or null when the
 *  ref is unrecognized — validation and normalization in one place. */
export function canonicalAudienceRef(ref: string): string | null {
  const parsed = parseAudienceRef(ref);
  if (!parsed) return null;
  if (parsed.kind === 'nobody') return 'nobody';
  if (parsed.kind === 'agent') {
    return parsed.mailbox.by === 'person'
      ? `person:${parsed.mailbox.person}`
      : `thread:${parsed.mailbox.threadId}`;
  }
  return null; // chat is never a stored ref (one-speaker rule)
}

/**
 * The audience for a schedule row (run-audiences #4; D-VL10). An explicit `audience`
 * column/frontmatter wins (e.g. `person:Kate` — its reports land on her conversation loop); a null
 * audience means the creating thread's agent. This is only where reports GO. The run itself always
 * acts for the schedule's account. The retired `output_target` flag was backfilled into the audience
 * encoding by migration 0013 — no shim survives.
 */
export function scheduleAudience(row: { threadId: string; audience: string | null }): Audience {
  const a = row.audience?.trim();
  if (a) {
    const parsed = parseAudienceRef(a);
    if (parsed) return parsed;
  }
  return { kind: 'agent', mailbox: { by: 'thread', threadId: row.threadId } };
}
