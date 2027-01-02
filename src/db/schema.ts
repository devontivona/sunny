import { sql } from 'drizzle-orm';
import {
  bigserial,
  boolean,
  date,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

/**
 * The message archive (durable-execution D-DE4, agent-memory keyword recall).
 * Sunny's self-owned conversation store (D-MG2) — every inbound and outbound
 * message. A generated `text_search` tsvector column + GIN index are added in a
 * follow-up SQL migration (drizzle can't express generated tsvector columns).
 *
 * Turn-grained transcript (D-MG9): a row carries a queryable envelope (channel,
 * thread_id, message_id, role, …), the rich AI SDK `UIMessage` as a `jsonb`
 * `payload` for verbatim replay, and the flattened `text` projection that backs
 * `text_search`/recall. The payload is nullable for legacy rows written before
 * D-MG9 (the loader falls back to `text` for those).
 */
export const messages = pgTable(
  'messages',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    channel: text('channel').notNull(),
    threadId: text('thread_id').notNull(),
    /** Transport message id (inbound) or our send id (outbound) — for dedup. */
    messageId: text('message_id').notNull(),
    role: text('role').notNull(), // 'user' | 'assistant'
    senderId: text('sender_id').notNull(),
    senderName: text('sender_name'),
    /** Flattened text projection for FTS/recall (the delivered/inbound text). */
    text: text('text').notNull(),
    /** Rich AI SDK `UIMessage` for this turn (verbatim replay); null on legacy rows (D-MG9). */
    payload: jsonb('payload'),
    isOwner: boolean('is_owner').notNull().default(false),
    timestamp: timestamp('timestamp', { withTimezone: true }).notNull(),
    /** Set when the turn for this inbound message completed (durable-execution D-DE1). */
    processedAt: timestamp('processed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // Recent-window reads: by thread, newest first.
    index('messages_thread_idx').on(t.threadId, t.timestamp),
    // Idempotency / dedup: a (channel, message id) is processed at most once.
    uniqueIndex('messages_channel_msgid_uniq').on(t.channel, t.messageId),
  ],
);

export type MessageRow = typeof messages.$inferSelect;
export type NewMessageRow = typeof messages.$inferInsert;

/**
 * Persisted schedules (scheduling D-SC1/2). The table is the source of truth —
 * a ~60s ticker dispatches due rows as Tier-2 durable jobs. Survives restarts.
 */
export const schedules = pgTable(
  'schedules',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    kind: text('kind').notNull(), // 'once' | 'interval' | 'cron'
    spec: text('spec').notNull(), // ISO timestamp | duration (e.g. '2h') | cron expr
    prompt: text('prompt').notNull(), // what Sunny should do when it fires
    threadId: text('thread_id').notNull(), // delivery target (default: owner DM)
    /** Whose schedule: the fired run acts for this account, and only they can see or cancel it.
     *  Null only on rows from before accounts; startup fills those in, and a row that still has
     *  none is refused, never run as the owner. */
    accountId: text('account_id'),
    /** Optional explicit audience (run-audiences #4; unified-voice-layer D-VL10):
     *  `person:<name>` | `nobody` | `thread:<id>` — the fired run is for that party regardless
     *  of the creating thread. Null → the creating thread's agent (the common per-person
     *  case). The retired `output_target` column was backfilled into this encoding
     *  (`silent` → `nobody`) and dropped in migration 0013. */
    audience: text('audience'),
    /** The grants the fired run is endowed ({ audience, authority } — tool-access spec; D-RA5).
     *  Attenuated against the creating turn's authority at creation. Null (legacy rows / default)
     *  → the memory-maintenance default (memory tools + message). */
    authority: text('authority').array(),
    timezone: text('timezone').notNull(),
    label: text('label'),
    nextRunAt: timestamp('next_run_at', { withTimezone: true }),
    active: boolean('active').notNull().default(true),
    lastRunAt: timestamp('last_run_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('schedules_due_idx').on(t.active, t.nextRunAt)],
);

/**
 * Outbound delivery tracking (delivery-status-tracking, 2026-07-07). One row per tracked
 * text send, keyed by Sendblue's `message_handle` — the async status callback's correlation
 * key. Sendblue's REST 2xx only means "accepted"; the real outcome (DELIVERED vs
 * ERROR/INTERNAL_ERROR) arrives later on the webhook, which previously nobody consumed —
 * a failed send left the turn recorded `delivered: 'text'` while the person got nothing
 * (the Kate phantom-send incidents, Jul 05 + Jul 07). `message_handle` is re-keyed to the
 * newest handle on each retry, so one row tracks a logical message across resends; the handles
 * it replaced stay in `earlier_handles`, because a send Sendblue called failed can still arrive.
 */
export const outboundDeliveries = pgTable(
  'outbound_deliveries',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    messageHandle: text('message_handle').notNull(),
    threadId: text('thread_id').notNull(),
    text: text('text').notNull(),
    /** 'sent' (awaiting status) | 'delivered' | 'retrying' (resend in flight) | 'failed'. */
    status: text('status').notNull().default('sent'),
    /** Sends performed for this logical message (initial send = 1). */
    attempts: integer('attempts').notNull().default(1),
    /** The most recent raw Sendblue status seen (observability). */
    lastStatus: text('last_status'),
    /** Handles of earlier sends of this message, so a late DELIVERED for one still counts. */
    earlierHandles: text('earlier_handles')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    /** While `retrying`: when to resend (or give up). Null once that has been acted on. */
    retryAt: timestamp('retry_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('outbound_deliveries_handle_idx').on(t.messageHandle)],
);

/**
 * Every Sendblue outbound status callback, verbatim timestamps (delivery-latency measurement).
 * `sendblueUpdatedAt` is Sendblue's own clock for the transition, so latency between two
 * statuses of one message is free of our webhook transit. One row per callback.
 */
export const outboundStatusEvents = pgTable(
  'outbound_status_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    messageHandle: text('message_handle').notNull(),
    status: text('status').notNull(),
    sendblueSentAt: timestamp('sendblue_sent_at', { withTimezone: true }),
    sendblueUpdatedAt: timestamp('sendblue_updated_at', { withTimezone: true }),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('outbound_status_events_handle_idx').on(t.messageHandle)],
);

export type OutboundDeliveryRow = typeof outboundDeliveries.$inferSelect;

/** Run history for schedules (scheduling D-SC5: retained for inspection). */
export const scheduleRuns = pgTable('schedule_runs', {
  id: uuid('id').primaryKey().defaultRandom(),
  scheduleId: uuid('schedule_id').notNull(),
  firedAt: timestamp('fired_at', { withTimezone: true }).notNull().defaultNow(),
  status: text('status').notNull(), // 'running' | 'completed' | 'failed'
  output: text('output'),
  error: text('error'),
  /** The WDK run doing the work, so a restarted process can find and watch it again. */
  wdkRunId: text('wdk_run_id'),
  /** The workflow input, kept so a run that dies can be started again. */
  input: jsonb('input'),
  /** Automatic restarts used so far. */
  restarts: integer('restarts').notNull().default(0),
});

export type ScheduleRunRow = typeof scheduleRuns.$inferSelect;
export type ScheduleRow = typeof schedules.$inferSelect;
export type NewScheduleRow = typeof schedules.$inferInsert;

/**
 * Web-dashboard authentication store (web-dashboard D-WD4). The dashboard runs as
 * a separate process but shares this Postgres; these are the ONLY tables it
 * writes. Everything else it touches (messages, schedules, memory files) is
 * read-only. Sessions are server-side + revocable; access requests are the
 * iMessage-approval device-pairing handshake.
 */

/** An issued, revocable browser session (httpOnly signed cookie carries the id). */
export const dashboardSessions = pgTable(
  'dashboard_sessions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** Coarse device hint captured at issuance (user-agent + IP/time). */
    deviceHint: text('device_hint'),
    revoked: boolean('revoked').notNull().default(false),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('dashboard_sessions_expiry_idx').on(t.revoked, t.expiresAt)],
);

/**
 * A pending device-pairing request. The owner approves by tapping a one-time
 * link (carrying `secret`) delivered to their DM; the requesting browser (bound
 * by a pending cookie) then exchanges the approved request for a session. Status
 * default-denies on timeout.
 */
export const accessRequests = pgTable(
  'access_requests',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** One-time approval secret; only ever delivered to the owner's DM. */
    secret: text('secret').notNull(),
    deviceHint: text('device_hint'),
    /** Set for a Sunny app sign-in: the roster identity asked to approve it. Null = a dashboard
     *  request. One kind of approval must never be spent as the other. */
    appIdentity: text('app_identity'),
    status: text('status').notNull().default('pending'), // 'pending' | 'approved' | 'denied' | 'expired' | 'consumed'
    /** The session minted when the approved request is exchanged (one-time). */
    sessionId: uuid('session_id'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    approvedAt: timestamp('approved_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('access_requests_status_idx').on(t.status, t.expiresAt)],
);

export type DashboardSessionRow = typeof dashboardSessions.$inferSelect;
export type AccessRequestRow = typeof accessRequests.$inferSelect;

/**
 * Durable parent↔child delegation links (durable-subagents D-DS2/D-DS6/D-DS8). One row per
 * delegated child run: who spawned it (`parentThreadId` — where the child's reports are
 * delivered), the child's own inbox thread (`childThreadId` — where parent→child steers land),
 * the run id (filled once started), lifecycle `status`, spawn `depth` (the anti-blowup cap), and
 * whether the child may itself delegate (`orchestrator`). Survives restart, so the supervisor can
 * re-attach its watchdog to in-flight children and enforce concurrency from the durable record,
 * not just in-memory state.
 */
export const subagentLinks = pgTable(
  'subagent_links',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** The spawning run's inbox thread — where this child's reports/failures are delivered. */
    parentThreadId: text('parent_thread_id').notNull(),
    /** The child's own inbox thread (D-DS12) — where parent→child steers land. Unique per child. */
    childThreadId: text('child_thread_id').notNull(),
    /** The WDK run id of the child, set once started (null briefly between insert and start). */
    childRunId: text('child_run_id'),
    /** The brief the child was given (for inspection). */
    task: text('task').notNull(),
    /** 'running' | 'done' | 'failed' | 'timeout' (D-DS6). */
    status: text('status').notNull().default('running'),
    /** Spawn depth (D-DS8): top-level children are depth 1; an orchestrator child's children 2… */
    depth: integer('depth').notNull().default(1),
    /** Whether this child may itself delegate (D-DS8: no sub-delegation unless an orchestrator). */
    orchestrator: boolean('orchestrator').notNull().default(false),
    /** Model id the child runs on (D-DS9), for inspection. */
    model: text('model'),
    /** The workflow input, kept so a child that dies can be started again. */
    input: jsonb('input'),
    /** Automatic restarts used so far. */
    restarts: integer('restarts').notNull().default(0),
    /** When the babysitter last sent this child a time check. */
    nudgedAt: timestamp('nudged_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('subagent_links_child_thread_uniq').on(t.childThreadId),
    // Concurrency/active-children lookups: by parent, by status.
    index('subagent_links_parent_idx').on(t.parentThreadId, t.status),
  ],
);

export type SubagentLinkRow = typeof subagentLinks.$inferSelect;
export type NewSubagentLinkRow = typeof subagentLinks.$inferInsert;

/**
 * Per-thread compaction summaries (context-lifecycle). Written by the dreaming job via
 * `sunny dream compact` (which owns the validations), read by window assembly as a
 * READ-TIME OVERLAY: [latest summary] + [verbatim rows strictly after the boundary].
 * Raw message rows are never deleted or mutated. The boundary is the `(created_at,
 * message_id)` tuple of a stored row — the SAME ordering `recentWindow` uses, so the
 * covered/replayed split is exact (no overlap, no gap). The latest row per thread wins
 * (`seq` — strict insert order); prior rows are retained for audit.
 */
export const threadCompactions = pgTable(
  'thread_compactions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** Strict insert order — "latest per thread" without createdAt tie ambiguity. */
    seq: bigserial('seq', { mode: 'number' }).notNull(),
    threadId: text('thread_id').notNull(),
    /** Boundary watermark: the covered-through row's `created_at`… */
    boundaryCreatedAt: timestamp('boundary_created_at', { withTimezone: true }).notNull(),
    /** …and `message_id` (the tuple tiebreaker, matching `recentWindow`'s ordering). */
    boundaryMessageId: text('boundary_message_id').notNull(),
    /** The summary replayed as the window's head (content contract in the dreaming schedule). */
    summary: text('summary').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('thread_compactions_thread_idx').on(t.threadId, t.seq)],
);

export type ThreadCompactionRow = typeof threadCompactions.$inferSelect;

/**
 * Each account's dreaming watermark (context-lifecycle): how far the digest has processed,
 * advanced only at the END of a successful dream (`sunny dream advance`) so a failed
 * dream reprocesses its span. Deliberately independent of per-thread compaction
 * boundaries — the dream may decline to compact a quiet thread yet must still memorize
 * its content exactly once. `id` is the account id. The old shared row (id 'global') is where an
 * owner with no row of their own starts from.
 */
export const dreamState = pgTable('dream_state', {
  id: text('id').primaryKey(),
  coveredThroughCreatedAt: timestamp('covered_through_created_at', {
    withTimezone: true,
  }).notNull(),
  coveredThroughMessageId: text('covered_through_message_id').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export type DreamStateRow = typeof dreamState.$inferSelect;

/**
 * Outbound short links (short-links spec). Every http(s) URL in outbound message
 * text is rewritten to `<SHORT_LINK_BASE_URL>/s/<hash>` at the Sendblue transport
 * seam; this table is the permanent hash → URL map behind `GET /s/[hash]`. Rows
 * never expire (links in old iMessage threads must keep working). The unique
 * index on `url` makes re-sends of the same URL reuse one hash.
 */
export const shortLinks = pgTable(
  'short_links',
  {
    /** 6-char base58-style hash (no 0OIl) — the `/s/<hash>` path segment. */
    hash: text('hash').primaryKey(),
    url: text('url').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('short_links_url_uniq').on(t.url)],
);

export type ShortLinkRow = typeof shortLinks.$inferSelect;

/**
 * Agent-minted public callback endpoints (callback-hosting spec). The
 * `oauth_callback` tool mints `<SHORT_LINK_BASE_URL>/cb/<token>` for CLI OAuth
 * redirect flows; the ungated `/cb/[token]` route does a single-capture
 * transition (pending → captured, conditional UPDATE — first hit wins), stores
 * the redirect's query params, and wakes the originating thread. Unknown,
 * expired, and cancelled tokens all render one non-committal page, so state
 * here is never observable from outside beyond an exact 128-bit token match.
 */
export const callbackEndpoints = pgTable(
  'callback_endpoints',
  {
    /** 22-char base64url token from 16 random bytes — the `/cb/<token>` path segment. */
    token: text('token').primaryKey(),
    /** The thread whose inbox is woken when the callback is hit. */
    threadId: text('thread_id').notNull(),
    /** Human-readable "what flow is this" label from the tool call. */
    label: text('label').notNull(),
    /** 'pending' | 'captured' | 'cancelled' (expiry is judged against ttl_expires_at). */
    status: text('status').notNull().default('pending'),
    ttlExpiresAt: timestamp('ttl_expires_at', { withTimezone: true }).notNull(),
    /** Parsed query params from the capturing hit. Short-lived OAuth codes, not live secrets. */
    capturedParams: jsonb('captured_params'),
    /** Capture metadata (CF-Connecting-IP, raw query string length, …) — never the params. */
    capturedMeta: jsonb('captured_meta'),
    capturedAt: timestamp('captured_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('callback_endpoints_thread_idx').on(t.threadId, t.status)],
);

export type CallbackEndpointRow = typeof callbackEndpoints.$inferSelect;

/**
 * Sunny iOS app channel (app-channel). `app_messages` is the app's own wire log: exactly what
 * each side sent, in order, with `seq` as the client's sync cursor. The agent's transcript stays
 * in `messages`, like every channel. `media` is an array of `AppMedia` (src/app-channel/media.ts).
 */
export const appMessages = pgTable(
  'app_messages',
  {
    /** Client-minted for user messages (so a retried POST is a no-op), server-minted otherwise. */
    id: text('id').primaryKey(),
    seq: bigserial('seq', { mode: 'number' }).notNull(),
    threadId: text('thread_id').notNull(),
    role: text('role').notNull(), // 'user' | 'assistant'
    text: text('text').notNull(),
    media: jsonb('media').notNull().default([]),
    /** The task this message is about: `{ id, title }`, as it was named when sent. */
    task: jsonb('task'),
    /** Things shown other than text and media, as AI SDK data parts. See `AppPart`. */
    parts: jsonb('parts').notNull().default([]),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('app_messages_thread_idx').on(t.threadId, t.seq)],
);

/** A paired phone. Its bearer token is this id, signed. Revoke the row to sign the phone out. */
export const appDevices = pgTable('app_devices', {
  id: uuid('id').primaryKey().defaultRandom(),
  deviceHint: text('device_hint'),
  /** Whose phone: an account id, or the phone number it was paired with. Null is refused. */
  identity: text('identity'),
  /** Expo push token, once they allow notifications. */
  pushToken: text('push_token'),
  revoked: boolean('revoked').notNull().default(false),
  lastSeenAt: timestamp('last_seen_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Counters that keep sign-in by text from being abused (`src/app-channel/signInLimits.ts`): texts
 * and tries per number, per address and overall, and the tries used on each number's current code.
 * Keys hold hashes, not numbers.
 */
export const signInLimits = pgTable(
  'sign_in_limits',
  {
    key: text('key').primaryKey(),
    count: integer('count').notNull(),
    resetsAt: timestamp('resets_at', { withTimezone: true }).notNull(),
  },
  (t) => [index('sign_in_limits_resets_idx').on(t.resetsAt)],
);

export type AppMessageRow = typeof appMessages.$inferSelect;
export type AppDeviceRow = typeof appDevices.$inferSelect;

/** Jobs a person and Sunny work on together (`src/tasks`). `person` is 'owner' or a roster number. */
export const tasks = pgTable(
  'tasks',
  {
    /** Eight hex characters: short enough for Sunny to copy reliably. */
    id: text('id').primaryKey(),
    person: text('person').notNull(),
    title: text('title').notNull(),
    description: text('description').notNull().default(''),
    /** See `src/tasks/status.ts`. */
    status: text('status').notNull(),
    /** What Sunny needs from the person; set only while `needs_you`. */
    ask: text('ask'),
    source: text('source').notNull().default(''),
    sourceUrl: text('source_url'),
    due: date('due', { mode: 'string' }),
    /** The running log: `TaskUpdate[]`, oldest first. */
    updates: jsonb('updates').notNull().default([]),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('tasks_person_idx').on(t.person, t.status)],
);

export type TaskRow = typeof tasks.$inferSelect;

/** The websites a person and Sunny have built (`src/apps`). `person` as in `tasks`. */
export const apps = pgTable(
  'apps',
  {
    /** Eight hex characters, like a task's. */
    id: text('id').primaryKey(),
    person: text('person').notNull(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    url: text('url').notNull(),
    /** One emoji, drawn as the app's icon. */
    emoji: text('emoji').notNull().default(''),
    /** For Sunny only: what it's for and how to work on it. Never sent to the phone. */
    notes: text('notes').notNull().default(''),
    /** Its id in `sunny-boxes`, for one this machine serves from a sandbox. */
    boxId: text('box_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('apps_person_url_idx').on(t.person, t.url)],
);

export type AppRow = typeof apps.$inferSelect;

/**
 * Who may use Sunny (`src/accounts`). `id` is also what `tasks.person` and `apps.person` store:
 * 'owner' for Devon, a phone number for the other owner, `acc_<hex>` for everyone who signs up.
 */
export const accounts = pgTable('accounts', {
  id: text('id').primaryKey(),
  /** Null until they say what to call them. */
  name: text('name'),
  /** 'owner' (the host's own people, listed in config.json) | 'member'. */
  role: text('role').notNull(),
  timezone: text('timezone').notNull(),
  /** Claimed once, when the welcome turn starts. */
  welcomedAt: timestamp('welcomed_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  /** Set = no access, as if the account did not exist. */
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
});

/** Every address that is this person (phone, email, Slack id), as `normalize` writes it. */
export const accountIdentities = pgTable(
  'account_identities',
  {
    identity: text('identity').primaryKey(),
    accountId: text('account_id')
      .notNull()
      .references(() => accounts.id, { onDelete: 'cascade' }),
  },
  (t) => [index('account_identities_account_idx').on(t.accountId)],
);

/**
 * Whose conversation a thread is. History search reads only the threads listed here for the account
 * asking. A private chat has exactly one row; a group has one per person in it (`shared`).
 */
export const threadAccounts = pgTable(
  'thread_accounts',
  {
    threadId: text('thread_id').notNull(),
    accountId: text('account_id')
      .notNull()
      .references(() => accounts.id, { onDelete: 'cascade' }),
    shared: boolean('shared').notNull().default(false),
  },
  (t) => [
    primaryKey({ columns: [t.threadId, t.accountId] }),
    uniqueIndex('thread_accounts_private_uniq')
      .on(t.threadId)
      .where(sql`not ${t.shared}`),
    index('thread_accounts_account_idx').on(t.accountId),
  ],
);

/** Who uploaded a file to the app. `id` is the media id the app is given. */
export const appMedia = pgTable(
  'app_media',
  {
    id: text('id').primaryKey(),
    accountId: text('account_id')
      .notNull()
      .references(() => accounts.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('app_media_account_idx').on(t.accountId)],
);

/** People who chose to share some things (family memory, apps) and can message each other. */
export const families = pgTable('families', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  createdBy: text('created_by').references(() => accounts.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const familyMembers = pgTable(
  'family_members',
  {
    familyId: text('family_id')
      .notNull()
      .references(() => families.id, { onDelete: 'cascade' }),
    accountId: text('account_id')
      .notNull()
      .references(() => accounts.id, { onDelete: 'cascade' }),
    joinedAt: timestamp('joined_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.familyId, t.accountId] }),
    index('family_members_account_idx').on(t.accountId),
  ],
);

/** An invitation by phone number, which may not have an account yet. */
export const familyInvites = pgTable(
  'family_invites',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    familyId: text('family_id')
      .notNull()
      .references(() => families.id, { onDelete: 'cascade' }),
    /** As `normalize` writes it. */
    phone: text('phone').notNull(),
    invitedBy: text('invited_by').references(() => accounts.id, { onDelete: 'set null' }),
    /** 'pending' | 'accepted' | 'declined' | 'cancelled' */
    status: text('status').notNull().default('pending'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    respondedAt: timestamp('responded_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('family_invites_pending_uniq')
      .on(t.familyId, t.phone)
      .where(sql`${t.status} = 'pending'`),
    index('family_invites_phone_idx').on(t.phone, t.status),
  ],
);

/** An app its owner lets a family see. */
export const appShares = pgTable(
  'app_shares',
  {
    appId: text('app_id')
      .notNull()
      .references(() => apps.id, { onDelete: 'cascade' }),
    familyId: text('family_id')
      .notNull()
      .references(() => families.id, { onDelete: 'cascade' }),
    sharedBy: text('shared_by')
      .notNull()
      .references(() => accounts.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.appId, t.familyId] })],
);

/** An app someone keeps at the top of their list: one of theirs, or one shared with them. */
export const appFavorites = pgTable(
  'app_favorites',
  {
    accountId: text('account_id')
      .notNull()
      .references(() => accounts.id, { onDelete: 'cascade' }),
    appId: text('app_id')
      .notNull()
      .references(() => apps.id, { onDelete: 'cascade' }),
  },
  (t) => [primaryKey({ columns: [t.accountId, t.appId] })],
);

export type AccountRow = typeof accounts.$inferSelect;
export type FamilyRow = typeof families.$inferSelect;
export type FamilyInviteRow = typeof familyInvites.$inferSelect;
/** What each model call cost (`src/spend`). One row per call that got a response. */
export const modelCalls = pgTable(
  'model_calls',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    /** When the response finished, which is when it is billed. */
    at: timestamp('at', { withTimezone: true }).notNull(),
    /** US dollars. Null until known: a call cut off mid-answer is priced later by its id. */
    costUsd: doublePrecision('cost_usd'),
    generationId: text('generation_id'),
    model: text('model').notNull(),
    feature: text('feature').notNull(),
    /** The rest is the `SpendSource`: 'chat' | 'subagent' | 'scheduled', or null if unknown. */
    kind: text('kind'),
    threadId: text('thread_id'),
    person: text('person'),
    taskId: text('task_id'),
    label: text('label'),
  },
  (t) => [index('model_calls_at_idx').on(t.at)],
);

export type ModelCallRow = typeof modelCalls.$inferSelect;

/** OpenRouter's running total for our key, read hourly: two readings say what it billed between. */
export const spendReadings = pgTable('spend_readings', {
  at: timestamp('at', { withTimezone: true }).primaryKey(),
  totalUsd: doublePrecision('total_usd').notNull(),
});
