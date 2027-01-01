import { finalizeSpeech } from '../agent/voice.js';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { and, desc, eq, isNull, ne, sql } from 'drizzle-orm';
import { RELAY_SENDER } from '../untrusted.js';
import type { Db } from '../db/client.js';
import { messages, scheduleRuns, schedules } from '../db/schema.js';
import type { SunnyConfig } from '../config/index.js';
import { loadCore, memoryPaths, readTopic, sanitizeTopic } from '../memory/index.js';
import type { Role } from '../gateway/auth.js';
import {
  accountName,
  accountsOf,
  configFor,
  OWNER_ACCOUNT_ID,
  type Account,
} from '../accounts/directory.js';
import { listCredentials } from '../credentials/index.js';
import { listMcpServers, serverHost } from '../mcp/registry.js';
import { computeNextRun, type FileScheduleRegistry } from '../scheduler/index.js';
import { loadAllSkills, parseSkill, sanitizeSkillName } from '../skills/index.js';
import { toolCatalog } from '../agent/tools/catalog.js';
import { renderableMedia, type AttachmentKind } from '../gateway/media.js';
import { getLiveBus, type LiveRun } from '../observability/live.js';
import { defaultRedactor } from '../observability/redact.js';
import {
  extractFinalText,
  extractInterimText,
  isDirectSpeech,
  extractTranslatorUpdates,
} from '../agent/delivery.js';

/**
 * Read-only data access for the dashboard (web-dashboard D-WD3/5). Reads the
 * memory files and Postgres through the gateway's shared runtime db. No method
 * here mutates Sunny's state; the only writes the dashboard makes are the auth
 * store (sessions/requests).
 */
/** Someone in the conversation, as opposed to someone whose message was passed on to it. */
const HERE = ne(messages.senderId, RELAY_SENDER);

export class DashboardData {
  constructor(
    private readonly db: Db,
    private readonly config: SunnyConfig,
    private readonly startedAt = Date.now(),
    /** File-defined schedules (builtin + standing, portability D6/D14) — merged into
     *  the schedules view alongside DB reminder rows, tagged by class. */
    private readonly fileSchedules: Pick<FileScheduleRegistry, 'list'> = { list: () => [] },
  ) {}

  // --- Memory --------------------------------------------------------------

  /** Devon's memory: this is his dashboard. Another account's profile is under People. */
  private paths(account = accountsOf(this.config).byId(OWNER_ACCOUNT_ID)) {
    return account && memoryPaths(this.config, { kind: 'account', account });
  }

  core() {
    const paths = this.paths();
    const core = paths && loadCore(paths);
    return { sunny: core?.sunny ?? '', user: core?.user ?? '', index: core?.index ?? '' };
  }

  /** INDEX.md + the topic docs under topics/, with their INDEX router lines. */
  topics(): { index: string; topics: { name: string; summary: string | null }[] } {
    const paths = this.paths();
    if (!paths) return { index: '', topics: [] };
    const list = (from: { INDEX: string; topicsDir: string }, prefix: string) => {
      const index = existsSync(from.INDEX) ? readFileSync(from.INDEX, 'utf8') : '';
      const summaries = parseIndexSummaries(index);
      const names = existsSync(from.topicsDir) ? readdirSync(from.topicsDir) : [];
      return names
        .filter((f) => f.endsWith('.md'))
        .map((f) => f.slice(0, -3))
        .sort()
        .map((name) => ({ name: `${prefix}${name}`, summary: summaries.get(name) ?? null }));
    };
    return {
      index: loadCore(paths).index,
      topics: [...list(paths, ''), ...(paths.shared ? list(paths.shared, 'owners:') : [])],
    };
  }

  topic(name: string): { name: string; content: string } | null {
    const shared = name.startsWith('owners:');
    const safe = `${shared ? 'owners:' : ''}${sanitizeTopic(name.replace(/^owners:/, ''))}`;
    const paths = this.paths();
    const content = paths && readTopic(paths, safe);
    return content === null ? null : { name: safe, content };
  }

  // --- People (multiplayer-family) -----------------------------------------

  /** Everyone with an account, and whether they have a profile yet. */
  people(): {
    people: { id: string; name: string; role: Role; identities: string[]; hasDoc: boolean }[];
  } {
    return {
      people: accountsOf(this.config)
        .all()
        .map((a) => ({
          id: a.id,
          name: accountName(a),
          role: a.role,
          identities: a.identities,
          hasDoc: existsSync(this.paths(a)!.USER!),
        })),
    };
  }

  /** One account with its profile. */
  person(
    id: string,
  ): { id: string; name: string; role: Role; identities: string[]; doc: string | null } | null {
    const account = accountsOf(this.config).byId(id);
    if (!account) return null;
    return {
      id,
      name: accountName(account),
      role: account.role,
      identities: account.identities,
      doc: loadCore(this.paths(account)!).user || null,
    };
  }

  /** What each owner has registered, labelled with whose it is when it isn't Devon's. */
  private registered<T extends { name: string }>(read: (runtimeDir: string) => T[]): T[] {
    const label = (a: Account, name: string) =>
      a.id === OWNER_ACCOUNT_ID ? name : `${name} (${accountName(a)})`;
    return accountsOf(this.config)
      .all()
      .filter((a) => a.role === 'owner')
      .flatMap((a) =>
        read(configFor(this.config, a).runtimeDir).map((x) => ({ ...x, name: label(a, x.name) })),
      );
  }

  // --- Capabilities (tools / credentials / skills) -------------------------
  // Observe-only directories (web-dashboard agent-tooling delta). Data-driven
  // from the live tool catalog, credential registry, and skill loader — no
  // values, no controls. Capabilities added by later tasks surface here for free.

  /** Registered tools: name + purpose + owner-only flag + input parameters. */
  tools(): { tools: ReturnType<typeof toolCatalog> } {
    return { tools: toolCatalog(this.config) };
  }

  /** The credential registry: names → `op://` references + purposes. References
   *  are pointers, never values (D-CR2/D-CR5) — no secret is ever served. */
  credentials(): { credentials: { name: string; reference: string; purpose: string | null }[] } {
    return {
      credentials: this.registered(listCredentials).map((c) => ({
        name: c.name,
        reference: c.reference,
        purpose: c.purpose ?? null,
      })),
    };
  }

  /** The MCP server registry (mcp D-MCP8): per server — name, host (NOT the
   *  token-bearing URL), transport, the auth reference BY NAME (never a value),
   *  enabled state, and the last-probed tool inventory. Data-driven from the registry,
   *  so a server added via `mcp_manage` surfaces here automatically. Observe-only. */
  mcpServers(): {
    servers: {
      name: string;
      host: string;
      transport: string;
      auth: string | null;
      enabled: boolean;
      purpose: string | null;
      probedAt: string | null;
      tools: { name: string; description: string }[];
    }[];
  } {
    return {
      servers: this.registered(listMcpServers).map((s) => ({
        name: s.name,
        host: serverHost(s.url),
        transport: s.transport,
        auth:
          s.auth?.kind === 'header'
            ? `header → ${s.auth.credential}`
            : s.auth?.kind === 'oauth'
              ? 'oauth'
              : null,
        enabled: s.enabled,
        purpose: s.purpose ?? null,
        probedAt: s.probe?.at ?? null,
        tools: s.probe?.tools ?? [],
      })),
    };
  }

  /** All skills across every root (primary + owned source repos), with description,
   *  trust tier, and source/provenance. */
  skills(): {
    skills: {
      name: string;
      description: string;
      trust: string;
      source: string | null;
      shadowsBuiltin: boolean;
    }[];
  } {
    return {
      skills: loadAllSkills(this.config).map((s) => ({
        name: s.name,
        description: s.description,
        trust: s.trust,
        source: s.source ?? null,
        shadowsBuiltin: s.shadowsBuiltin ?? false,
      })),
    };
  }

  /** One skill in full: its metadata, the rendered SKILL.md body, and the other
   *  files in its directory (scripts/, references/, assets/). Resolves across all
   *  roots via the skill's own SKILL.md path. Observe-only. */
  skill(name: string): {
    name: string;
    description: string;
    trust: string;
    source: string | null;
    body: string;
    files: string[];
  } | null {
    let slug: string;
    try {
      slug = sanitizeSkillName(name);
    } catch {
      return null;
    }
    const record = loadAllSkills(this.config).find((r) => sanitizeSkillName(r.name) === slug);
    if (!record) return null;
    return {
      name: record.name,
      description: record.description,
      trust: record.trust,
      source: record.source ?? null,
      body: parseSkill(readFileSync(record.file, 'utf8')).body,
      files: listSkillFiles(dirname(record.file)),
    };
  }

  // --- Conversation --------------------------------------------------------

  async threads(limit = 50) {
    const grouped = await this.db
      .select({
        threadId: messages.threadId,
        lastAt: sql<string>`max(${messages.timestamp})`.as('last_at'),
        count: sql<number>`count(*)::int`.as('msg_count'),
      })
      .from(messages)
      .groupBy(messages.threadId)
      .orderBy(desc(sql`max(${messages.timestamp})`))
      .limit(limit);

    const out = [];
    for (const g of grouped) {
      const [latest] = await this.db
        .select()
        .from(messages)
        .where(eq(messages.threadId, g.threadId))
        .orderBy(desc(messages.timestamp))
        .limit(1);
      // ALL distinct human participants (assistant rows are all "Sunny") — not just the
      // last sender, so a group/multi-person thread shows a stable roster rather than
      // flipping label with whoever texted most recently.
      const partRows = await this.db
        .selectDistinct({ senderName: messages.senderName, senderId: messages.senderId })
        .from(messages)
        .where(and(eq(messages.threadId, g.threadId), eq(messages.role, 'user'), HERE));
      const participants = participantNames(partRows);
      out.push({
        threadId: g.threadId,
        channel: channelForThread(g.threadId, latest?.channel ?? 'imessage'),
        participants,
        label: participants.join(', ') || threadLabel(g.threadId),
        isGroup: isGroupThread(g.threadId),
        lastAt: new Date(g.lastAt).toISOString(),
        count: Number(g.count),
        preview: (latest?.text ?? '').slice(0, 120),
      });
    }
    return out;
  }

  async thread(threadId: string, limit = 50) {
    const rows = await this.db
      .select()
      .from(messages)
      .where(eq(messages.threadId, threadId))
      .orderBy(desc(messages.timestamp))
      .limit(limit);
    const ordered = rows.reverse();
    // All participants across the WHOLE thread (not just the windowed messages above), so the
    // title lists everyone even in a long thread.
    const partRows = await this.db
      .selectDistinct({ senderName: messages.senderName, senderId: messages.senderId })
      .from(messages)
      .where(and(eq(messages.threadId, threadId), eq(messages.role, 'user'), HERE));
    const participants = participantNames(partRows);
    // Each human sender's role, for the badge.
    const people = accountsOf(this.config);
    const roleOf = (senderId: string) =>
      (people.byId(senderId) ?? people.byIdentity(senderId))?.role ?? null;
    return {
      threadId,
      channel: channelForThread(threadId, ordered[0]?.channel ?? 'imessage'),
      participants,
      isGroup: isGroupThread(threadId),
      label: participants.join(', ') || threadLabel(threadId),
      messages: ordered.map((r) =>
        toConversationMessage(r, r.role === 'user' ? roleOf(r.senderId) : null),
      ),
    };
  }

  async search(query: string, limit = 25) {
    if (!query.trim()) return { results: [] };
    // Match SNIPPETS, not whole rows (context-lifecycle projection v2): the `text`
    // projection now includes tool-result extracts, so a full row can be ~100KB of tool
    // output — the headline shows just the matched fragments.
    const rows = await this.db
      .select({
        id: messages.id,
        threadId: messages.threadId,
        role: messages.role,
        timestamp: messages.timestamp,
        senderName: messages.senderName,
        snippet: sql<string>`ts_headline('english', ${messages.text}, plainto_tsquery('english', ${query}), 'StartSel=«, StopSel=», MaxFragments=2, MaxWords=40')`,
      })
      .from(messages)
      .where(sql`"text_search" @@ plainto_tsquery('english', ${query})`)
      .orderBy(desc(messages.timestamp))
      .limit(limit);
    return {
      results: rows.map((r) => ({
        id: r.id,
        threadId: r.threadId,
        role: r.role as 'user' | 'assistant',
        timestamp: r.timestamp.toISOString(),
        senderName: r.senderName ?? null,
        text: r.snippet,
      })),
    };
  }

  // --- Schedules & runs ----------------------------------------------------

  async schedules(runLimit = 10) {
    const rows = await this.db.select().from(schedules).orderBy(desc(schedules.createdAt));
    const out = [];
    // File-defined schedules first (builtin system jobs + standing identity jobs),
    // tagged so the UI can label the class; their run history lives in
    // `schedule_runs` under each schedule's deterministic id like any other row.
    for (const s of [...this.fileSchedules.list(), ...rows]) {
      const fileClass = 'fileClass' in s ? s.fileClass : null;
      const builtin = fileClass !== null;
      const runs = await this.db
        .select()
        .from(scheduleRuns)
        .where(eq(scheduleRuns.scheduleId, s.id))
        .orderBy(desc(scheduleRuns.firedAt))
        .limit(runLimit);
      out.push({
        id: s.id,
        /** 'builtin' | 'standing' for file schedules; null for DB reminder rows. */
        fileClass,
        kind: s.kind,
        spec: s.spec,
        label: s.label,
        prompt: s.prompt,
        threadId: s.threadId,
        timezone: s.timezone,
        active: s.active,
        nextRunAt: builtin
          ? (computeNextRun('cron', s.spec, new Date(), s.timezone)?.toISOString() ?? null)
          : (s.nextRunAt?.toISOString() ?? null),
        lastRunAt: builtin
          ? (runs[0]?.firedAt.toISOString() ?? null)
          : (s.lastRunAt?.toISOString() ?? null),
        runs: runs.map((r) => ({
          id: r.id,
          firedAt: r.firedAt.toISOString(),
          status: r.status,
          output: r.output,
          error: r.error,
        })),
      });
    }
    return out;
  }

  // --- Durable jobs (WDK runs) ---------------------------------------------
  // Observe-only view of the Workflow DevKit world: scheduled runs (runScheduledJob),
  // subagents (runSubagent), and conversation turns are durable workflow runs recorded
  // in the `workflow.*` schema. The dashboard surfaces them so a job that hangs or
  // fails is visible (previously there was no signal anywhere). Read-only; the WDK
  // tables aren't in the app's drizzle schema, so this reads them with raw SQL.

  async jobs(limit = 30): Promise<{
    jobs: {
      id: string;
      kind: string;
      name: string;
      status: string;
      createdAt: string;
      startedAt: string | null;
      completedAt: string | null;
      durationMs: number | null;
      stepCount: number;
      failedSteps: number;
    }[];
  }> {
    const res = await this.db.execute(sql`
      select r.id, r.name, r.status, r.created_at, r.started_at, r.completed_at,
        (select count(*)::int from workflow.workflow_steps s where s.run_id = r.id) as step_count,
        (select count(*)::int from workflow.workflow_steps s
           where s.run_id = r.id and s.status = 'failed') as failed_steps
      from workflow.workflow_runs r
      where r.name not like '%runConversation%'
      order by r.created_at desc
      limit ${limit}
    `);
    const rows = rowsOf(res);
    const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);
    return {
      jobs: rows.map((r) => {
        const startedAt = iso(r.started_at);
        const completedAt = iso(r.completed_at);
        return {
          id: String(r.id),
          kind: jobKind(String(r.name)),
          name: String(r.name),
          status: String(r.status),
          createdAt: iso(r.created_at) ?? new Date(0).toISOString(),
          startedAt,
          completedAt,
          durationMs:
            startedAt && completedAt
              ? new Date(completedAt).getTime() - new Date(startedAt).getTime()
              : null,
          stepCount: Number(r.step_count ?? 0),
          failedSteps: Number(r.failed_steps ?? 0),
        };
      }),
    };
  }

  /** Total stored stream chunks for a run (single `_user` stream per run) — the live view's
   *  tail-window replay needs the absolute index to keep SSE resume ids correct. */
  async jobStreamChunkCount(runId: string): Promise<number> {
    const res = await this.db.execute(sql`
      select count(*)::int as n from workflow.workflow_stream_chunks where run_id = ${runId}
    `);
    const rows = rowsOf(res);
    return Number(rows[0]?.n ?? 0);
  }

  // --- Live runs (active now) ----------------------------------------------
  // The unified "what is Sunny doing right now" feed for the home indicator and
  // the live views (live-conversation-streaming). Two sources, one shape:
  // in-flight TURNS come from the in-process live bus (ephemeral, this process),
  // and actively-running JOBS are derived from the durable WDK world (so a job
  // that was running before a restart still shows as active). Read-only.

  async activeRuns(): Promise<{ runs: LiveRun[] }> {
    const turns = getLiveBus().activeTurns();
    const jobs = await this.activeJobs();
    return { runs: [...turns, ...jobs] };
  }

  private async activeJobs(): Promise<LiveRun[]> {
    // Tier-2 background/scheduled jobs only. Per-turn conversational runs (runConversation)
    // are surfaced as live TURNS via the in-process LiveBus (the gateway bridges their WDK
    // stream into it), so they must NOT also appear here as jobs — exclude them.
    const res = await this.db.execute(sql`
      select r.id, r.name, r.created_at, r.started_at,
        (select count(*)::int from workflow.workflow_steps s where s.run_id = r.id) as step_count
      from workflow.workflow_runs r
      where r.status = 'running'
        and r.name not like '%runConversation%'
      order by r.created_at desc
      limit 20
    `);
    const rows = rowsOf(res);
    return rows.map((r) => {
      const started = r.started_at ?? r.created_at;
      return {
        runId: String(r.id),
        kind: 'job' as const,
        threadId: null,
        label: jobKind(String(r.name)),
        status: 'running' as const,
        startedAt: (started ? new Date(started as string) : new Date(0)).toISOString(),
        steps: Number(r.step_count ?? 0),
        // Jobs run on the same model with high effort (workflows/job.ts).
        model: 'deepseek/deepseek-v4.1-flash-1214',
        effort: 'high',
        usage: null,
        traceUrl: null,
      };
    });
  }

  // --- Activity & health ---------------------------------------------------

  async activity(limit = 50) {
    const rows = await this.db
      .select()
      .from(messages)
      .where(eq(messages.role, 'assistant'))
      .orderBy(desc(messages.timestamp))
      .limit(limit);
    return {
      turns: rows.map((r) => {
        const meta = metaOf(r.payload);
        return {
          id: r.id,
          threadId: r.threadId,
          timestamp: r.timestamp.toISOString(),
          model: typeof meta.model === 'string' ? meta.model : null,
          delivery: typeof meta.delivered === 'string' ? meta.delivered : null,
          // Whether the delivery-recovery backstop fired this turn (D-MG8). A
          // healthy system trends this toward zero; track it to catch elicitation
          // regressions early.
          recovered: meta.recovered === true,
          steps: typeof meta.steps === 'number' ? meta.steps : null,
          usage: normalizeUsage(meta.usage),
        };
      }),
    };
  }

  async health() {
    const now = Date.now();
    // Database ping.
    let database = { ok: false, detail: 'unreachable' };
    try {
      await this.db.execute(sql`select 1`);
      database = { ok: true, detail: 'connected' };
    } catch (err) {
      database = { ok: false, detail: String(err).slice(0, 120) };
    }

    // Scheduler liveness: a far-overdue active schedule implies the gateway's
    // ticker isn't firing. (The ticker itself lives in the gateway process.)
    let scheduler = { ok: true, detail: 'idle' };
    let unprocessedInbound = 0;
    try {
      const active = await this.db.select().from(schedules).where(eq(schedules.active, true));
      const overdue = active.filter((s) => s.nextRunAt && s.nextRunAt.getTime() < now - 5 * 60_000);
      scheduler = {
        ok: overdue.length === 0,
        detail:
          overdue.length === 0
            ? `${active.length} active`
            : `${overdue.length} overdue — ticker may be stalled`,
      };
      const [cnt] = await this.db
        .select({ n: sql<number>`count(*)::int` })
        .from(messages)
        .where(and(eq(messages.role, 'user'), isNull(messages.processedAt)));
      unprocessedInbound = Number(cnt?.n ?? 0);
    } catch {
      scheduler = { ok: false, detail: 'query failed' };
    }

    // The gateway shares this process now (folded into Nitro, D-WD1) — if these
    // routes are serving, the gateway runtime is up. Surface inbound backlog as
    // the meaningful liveness signal via `unprocessedInbound` below.
    const gateway = { ok: true, detail: 'in-process' };

    const uptime = Math.round((now - this.startedAt) / 1000);
    return {
      service: { ok: true, detail: `up ${formatDuration(uptime)}` },
      database,
      scheduler,
      gateway,
      unprocessedInbound,
      generatedAt: new Date().toISOString(),
    };
  }
}

// --- helpers ---------------------------------------------------------------

/** List every file in a skill directory as sorted, dir-relative paths (e.g.
 *  `SKILL.md`, `scripts/build.sh`, `assets/theme.css`) — so the dashboard can show
 *  what else ships with a skill beyond SKILL.md. */
function listSkillFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (rel: string) => {
    for (const entry of readdirSync(join(dir, rel), { withFileTypes: true })) {
      if (entry.name === '.git') continue;
      const r = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(r);
      else if (entry.isFile()) out.push(r);
    }
  };
  walk('');
  return out.sort();
}

/** Humanize a WDK run name (`workflow//./workflows/scheduledJob//runScheduledJob`) for display. */
function jobKind(name: string): string {
  // Historical rows may still name the retired background-job engine (runJob).
  if (name.endsWith('runJob')) return 'Background job (retired)';
  if (name.endsWith('runScheduledJob')) return 'Scheduled job';
  // Durable Tier-1 conversational runs (durable-main-loop) surface here as WDK runs
  // label them as conversations rather than jobs.
  if (name.endsWith('runConversation')) return 'Conversation';
  return name.split('//').filter(Boolean).pop() ?? name;
}

/** Parse `- name — summary` / `name: summary` lines from INDEX.md. */
function parseIndexSummaries(index: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const line of index.split('\n')) {
    const m = /(?:topics\/)?([a-z0-9_-]+)(?:\.md)?\s*[—:–-]\s*(.+)$/i.exec(line.trim());
    if (m && m[1] && m[2]) map.set(sanitizeTopic(m[1]), m[2].trim());
  }
  return map;
}

/** Pretty-print a duration in seconds as the two largest units (e.g. "3d 4h", "45m"). */
function formatDuration(totalSeconds: number): string {
  const d = Math.floor(totalSeconds / 86400);
  const h = Math.floor((totalSeconds % 86400) / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  const s = totalSeconds % 60;
  const parts: string[] = [];
  if (d) parts.push(`${d}d`);
  if (h) parts.push(`${h}h`);
  if (m) parts.push(`${m}m`);
  if (s && parts.length < 2) parts.push(`${s}s`);
  return parts.slice(0, 2).join(' ') || '0s';
}

function isGroupThread(threadId: string): boolean {
  return threadId.split(':')[2] === 'g';
}

/** Distinct human participant names for a thread, deterministic (sorted), de-duplicated.
 *  Falls back to the raw sender id when a row has no display name. */
function participantNames(rows: { senderName: string | null; senderId: string }[]): string[] {
  const seen = new Set<string>();
  const names: string[] = [];
  for (const r of rows) {
    const n = r.senderName?.trim() || r.senderId;
    if (n && !seen.has(n)) {
      seen.add(n);
      names.push(n);
    }
  }
  return names.sort((a, b) => a.localeCompare(b));
}

/** The channel a thread lives on, derived from the threadId's transport prefix — reliable even
 *  though stored assistant/outbound rows default their `channel` to 'imessage' (they're written
 *  with only a threadId). `sendblue:` → imessage; `loopback:` → loopback; otherwise fall back to
 *  the stored row channel. */
function channelForThread(threadId: string, fallback: string): string {
  const transport = threadId.split(':')[0];
  if (transport === 'sendblue') return 'imessage';
  if (transport === 'loopback') return 'loopback';
  if (transport === 'app') return 'app';
  return fallback;
}

/** Fallback label when a thread has no human participants (e.g. only assistant rows).
 *  Prefers a decoded phone number; otherwise a short group/thread tag. */
function threadLabel(threadId: string): string {
  if (isGroupThread(threadId)) {
    const gid = threadId.split(':')[3] ?? '';
    return `Group ${gid.slice(0, 8)}`;
  }
  // Sendblue encodes the contact as base64 of the phone number — decode it to a
  // short, human-readable number rather than showing the raw base64 blob.
  const tail = threadId.split(':').pop() ?? threadId;
  try {
    const decoded = Buffer.from(tail, 'base64').toString('utf8');
    if (/^\+?[0-9]{7,15}$/.test(decoded)) return decoded;
  } catch {
    /* not base64 — fall through */
  }
  return tail;
}

interface UiPart {
  type: string;
  text?: string;
  input?: { text?: string };
}

function metaOf(payload: unknown): Record<string, unknown> {
  if (payload && typeof payload === 'object' && 'metadata' in payload) {
    const m = (payload as { metadata?: unknown }).metadata;
    if (m && typeof m === 'object') return m as Record<string, unknown>;
  }
  return {};
}

function partsOf(payload: unknown): UiPart[] {
  if (payload && typeof payload === 'object' && 'parts' in payload) {
    const p = (payload as { parts?: unknown }).parts;
    if (Array.isArray(p)) return p as UiPart[];
  }
  return [];
}

/**
 * Safely extract the `rows` array from a raw `db.execute` result. The WDK tables aren't in the
 * app's drizzle schema, so those queries return an untyped driver envelope; guard the shape so a
 * driver returning a different shape (or no `rows`) degrades to an empty list instead of throwing
 * at the `.map` call site.
 */
export function rowsOf(res: unknown): Record<string, unknown>[] {
  if (res && typeof res === 'object' && 'rows' in res) {
    const r = (res as { rows?: unknown }).rows;
    if (Array.isArray(r)) return r as Record<string, unknown>[];
  }
  return [];
}

/**
 * The text of a plain `text` UI part, only when it is actually a non-empty string. Persisted JSONB
 * parts are untyped at this boundary, so a legacy or wrong-shape row must not inject a non-string
 * value into the rendered conversation — such a part is skipped.
 */
export function textOfPart(p: UiPart): string | null {
  return p.type === 'text' && typeof p.text === 'string' && p.text ? p.text : null;
}

/**
 * The text of a `send_message` tool part, guarded to a real non-empty string (see {@link
 * textOfPart}) — a legacy/wrong-shape row degrades to skipped rather than rendering garbage.
 */
export function sendMessageText(p: UiPart): string | null {
  return p.type === 'tool-send_message' && typeof p.input?.text === 'string' && p.input.text
    ? p.input.text
    : null;
}

function normalizeUsage(usage: unknown) {
  if (!usage || typeof usage !== 'object') return null;
  const u = usage as Record<string, unknown>;
  const num = (v: unknown) => (typeof v === 'number' ? v : null);
  return { in: num(u.in), out: num(u.out), cached: num(u.cached), cacheWrite: num(u.cacheWrite) };
}

/**
 * Renderable image attachments for a row (messaging-media D-MM9). Disk-backed
 * media (inbound, or durable outbound copies) is served through the authenticated
 * dashboard route, addressed by row id + index; an external URL is rendered as-is.
 */
function mediaAttachments(rowId: string, payload: unknown) {
  const out: { kind: AttachmentKind; mediaType: string; name: string; src: string }[] = [];
  renderableMedia(payload).forEach((m, i) => {
    const src = m.disk ? `/dashboard/api/media?msg=${encodeURIComponent(rowId)}&i=${i}` : m.url;
    if (src) out.push({ kind: m.kind, mediaType: m.mediaType, name: m.name, src });
  });
  return out;
}

/** Turn a stored message row into the dashboard's conversation shape (D-WD3). */
function toConversationMessage(row: typeof messages.$inferSelect, senderRole: Role = null) {
  const parts = partsOf(row.payload);
  const meta = metaOf(row.payload);
  const attachments = mediaAttachments(row.id, row.payload);
  if (row.role === 'user') {
    const text = parts
      .map(textOfPart)
      .filter((t): t is string => t !== null)
      .join('\n');
    return {
      id: row.id,
      role: 'user' as const,
      timestamp: row.timestamp.toISOString(),
      senderName: row.senderName ?? null,
      senderRole,
      delivered: [text || row.text].filter(Boolean),
      allTextSent: false,
      attachments,
      scratch: null,
      delivery: null,
      recovered: false,
      steps: null,
      usage: null,
      parts: null,
    };
  }
  // Assistant: delivered = each send_message (tool mode), or the relayed progress updates +
  // final reply bubbles (text-delivery mode); scratch = the never-delivered text (all text
  // parts in tool mode; the interim narration in text mode).
  const uiParts = parts as unknown as Parameters<typeof extractFinalText>[0];
  const textMode = meta.delivered === 'text';
  // `speechMode: 'direct'` rows: every text part was sent, so there is no scratch.
  const direct = isDirectSpeech(meta);
  const delivered = direct
    ? parts
        .map(textOfPart)
        .map((t) => finalizeSpeech(t ?? '', 'speaker').final.trim())
        .filter(Boolean)
    : textMode
      ? [
          ...extractTranslatorUpdates(uiParts).map((u) => u.text),
          // The <no-reply/> sentinel persists in the row but was never delivered.
          ...[finalizeSpeech(extractFinalText(uiParts), 'speaker').final].filter(Boolean),
        ]
      : parts.map(sendMessageText).filter((t): t is string => t !== null);
  const scratch = (
    direct
      ? ''
      : textMode
        ? extractInterimText(uiParts)
        : parts
            .map(textOfPart)
            .filter((t): t is string => t !== null)
            .join('\n')
  ).trim();
  return {
    id: row.id,
    role: 'assistant' as const,
    timestamp: row.timestamp.toISOString(),
    senderName: row.senderName ?? null,
    senderRole: null as Role,
    delivered: delivered.length > 0 || direct ? delivered : row.text ? [row.text] : [],
    allTextSent: direct,
    attachments,
    scratch: scratch || null,
    delivery: typeof meta.delivered === 'string' ? meta.delivered : null,
    // Whether this turn required the delivery-recovery backstop ("de-poisoning",
    // D-MG8) — the same signal as the Activity "Backstop" column. Drives the [R].
    recovered: meta.recovered === true,
    steps: typeof meta.steps === 'number' ? meta.steps : null,
    usage: normalizeUsage(meta.usage),
    // The full per-step trajectory (D live-conversation-streaming): the stored
    // UIMessage parts (tool calls, results, scratch, step boundaries), redacted,
    // so the dashboard renders historical turns in the same expanded view as the
    // live stream. Tool args carry only references by invariant; redact defensively.
    parts: defaultRedactor().redact(parts),
  };
}
