# Sunny

A self-hosted, single-user **personal AI agent** that runs on a home server and acts on its owner's behalf — interacting with the machine, building and running sites, doing research, browsing the web with the owner's credentials, handling email and todos. The primary interface is **iMessage**, with other channels (Telegram, email, CLI, web) added over time.

The architecture is inspired by Nous Research's **Hermes Agent**, re-implemented on a **TypeScript / Vercel** substrate (AI SDK + Chat SDK + Workflow DevKit) with **Claude Sonnet 5**.

## Running & deploying

Sunny runs as **one unified long-lived service** — **Vite hosting Nitro + the Workflow DevKit
(WDK)** — supervised by **devbox** behind a Cloudflare tunnel. The single process serves the
React dashboard SPA (with HMR), the read-only JSON API, the Sendblue webhook, and the durable
agent. The agent core speaks only the normalized `Gateway` seam, with the iMessage transport
(Chat SDK + `chat-adapter-sendblue`) behind it.

### Components

- **Server** — one process from `vite.config.unified.ts` (`[nitro(), react(), tailwindcss(),
workflow()]`): Vite serves the SPA (`app/`) with HMR, and **Nitro**, hosted inside it, serves
  the read-only JSON API (`/dashboard/api/*`), the Sendblue webhook + `/health` (routes in
  `server/`), and the durable runtime (agent/gateway/memory/scheduler in `src/`, durable
  workflows in `workflows/`). WDK's `"use workflow"` / `"use step"` transform is applied by the
  `workflow()` Vite plugin.
- **Postgres** — a dedicated **`sunny-postgres`** Docker container (pgvector image) on
  `localhost:5544`, db `sunny`. One instance holds the message archive + tsvector FTS,
  schedules, and the WDK world (`workflow` + `graphile_worker` schemas) — consolidated per
  D-DE4. App migrations AND the WDK world tables auto-apply idempotently at startup (manual
  equivalent: `npm run db:setup-world`).
- **Observability** — a self-hosted **Langfuse** stack (`deploy/langfuse/docker-compose.yml`),
  Sunny's OTLP trace backend + trace/trajectory store + cost/usage dashboards (D-OB7). All
  services (web + Postgres/Clickhouse/Redis/minio) bind to `127.0.0.1`. The web UI is published
  via **devbox** at `https://langfuse.waywardlane.com`, gated by Langfuse's own login — a
  deliberate egress exception (the UI is password-protected; trace data still lives only on this
  host, no Langfuse Cloud). Sunny exports to `localhost:3010` locally. `devbox rm langfuse` +
  SSH tunnel for a stricter, off-internet posture.
- **Supervisor (home server)** — the unified app runs as the **`sunny`** systemd _user_
  service (`scripts/setup-sunny-service.sh`; `Restart=always`, linger enabled → starts at
  boot, survives reboot). The public URL is **`https://snny.ai`**, served by the
  project-owned `snny` Cloudflare tunnel (`scripts/setup-snny-tunnel.sh` →
  `sunny-snny-tunnel.service`). No devbox dependency; the former
  `sunny.waywardlane.com` devbox host is retired.
- **Secrets** — env-only (`.env` locally / the service environment in prod):
  `ANTHROPIC_API_KEY`, `SENDBLUE_API_KEY`, `SENDBLUE_API_SECRET`, `SENDBLUE_FROM_NUMBER`,
  `SENDBLUE_WEBHOOK_SECRET`, `DATABASE_URL`, `WORKFLOW_TARGET_WORLD`, `WORKFLOW_POSTGRES_URL`,
  `DASHBOARD_SESSION_SECRET` for dashboard and app auth, `TWILIO_ACCOUNT_SID`,
  `TWILIO_AUTH_TOKEN` and `TWILIO_VERIFY_SERVICE_SID` for the app's sign-in codes, and `DASHBOARD_PUBLIC_URL` — this host's
  public URL, used for approve links, MCP OAuth, and outbound media links (no default: unset,
  those features degrade with a loud warning). Non-secret settings live in
  `~/.sunny/config.json`; the memory soul lives under `~/.sunny/state/memory/` (inside the
  `state` repo, alongside `credentials.json` and `sites/`).

  Developer-authored runtime content is git-committed under **`agent/`** (portability):
  `agent/builtin/` (builtin skills + system schedules — read in place, authoritative, updated
  by code deploy) and `agent/seeds/` (memory starters + default config — materialized
  write-if-missing on first run).

### First-time setup

```bash
# 1. Dedicated Postgres (isolated from anything else on the box)
docker run -d --name sunny-postgres --restart unless-stopped \
  -e POSTGRES_USER=sunny -e POSTGRES_PASSWORD=<pw> -e POSTGRES_DB=sunny \
  -p 5544:5432 -v sunny-pgdata:/var/lib/postgresql/data pgvector/pgvector:pg16

# 2. Deps + env
npm install
cp .env.example .env   # fill keys; DATABASE_URL=postgres://sunny:<pw>@localhost:5544/sunny
                       # WORKFLOW_TARGET_WORLD=@workflow/world-postgres; WORKFLOW_POSTGRES_URL=$DATABASE_URL
                       # DASHBOARD_SESSION_SECRET=$(openssl rand -base64 32)   # enables the dashboard
# Host CLIs Sunny's bash tool (and the coding skill) lean on: rg, jq, fd, git, gh, tmux.
sudo apt install -y ripgrep jq fd-find gh tmux   # or user-local static binaries in ~/.local/bin —
                       # then make sure the sunny SERVICE's PATH includes them (the devbox cmd's
                       # exported PATH), not just your login shell.

# Optional: voice memos in the iOS app are transcribed on this machine (model: ~670 MB).
scripts/setup-transcription.sh

# 3. Preflight — checks env, host CLIs, git auth, DB, and WDK tables with remediation hints
npm run doctor
#    (DB provisioning is automatic: app migrations AND WDK world tables apply on first boot.)

# 4. Owners: add your iMessage phone/email to ~/.sunny/config.json → owner.identities
#    "family" (optional) lists further owners, equal to you in every way, including the shell:
#      "family": [{ "name": "Kate", "identities": ["+17195551234"] }]
#    Each owner has their own chats, memory, tasks and schedules; owners share credentials
#    and MCP servers.
#    Everyone else is a member: they use the app, and their shell, files and apps are in a
#    sandbox of their own, never on this host.
#    See "Accounts" below. A group thread is answered only when EVERYONE in it is an owner.

# 5. (Observability) Stand up self-hosted Langfuse — Sunny's trace backend (D-OB7)
cp deploy/langfuse/.env.example deploy/langfuse/.env   # fill generated secrets + INIT keys (see that file)
# Publish + supervise via devbox (Caddy + Cloudflare tunnel); set NEXTAUTH_URL to the public URL.
devbox add langfuse -d "$PWD/deploy/langfuse" -c "PATH=/snap/bin:/usr/bin:/bin docker compose up" -p 3010
#  → the LANGFUSE_INIT_* keys provision the project headlessly on first boot. Copy that same
#    public/secret pair into the repo-root .env as LANGFUSE_PUBLIC_KEY / LANGFUSE_SECRET_KEY,
#    and set LANGFUSE_BASE_URL=http://localhost:3010 (Sunny exports from the same host).
#    UI: https://langfuse.waywardlane.com (Langfuse login). Local-only instead? Drop the devbox
#    step, `docker compose up -d`, set NEXTAUTH_URL=http://localhost:3010, SSH-tunnel :3010.
#    Tracing is on when the keys are present; unset → tracing is a no-op.
```

### Run it

- **Launch the unified app:** `npm run dev:unified` — the one command. Vite hosts Nitro + WDK
  on `$PORT`: the SPA (HMR) + server-route hot-reload + WDK rebuilds, all in one process.
- **Operate it (home server):** the `sunny` systemd user service runs that same
  build-then-serve command, exposed at `https://snny.ai` over the dedicated `snny`
  Cloudflare tunnel (reboot survival + crash auto-restart):
  ```bash
  journalctl --user -u sunny -f   #  tail  ·  systemctl --user restart sunny  ·  systemctl --user status sunny
  ```
  HMR works over the tunnel via `server.hmr = { protocol: 'wss', clientPort: 443 }` +
  `allowedHosts` (in `vite.config.unified.ts`). To run a second instance against the shared
  Postgres (e.g. a staged cutover), isolate its Nitro `buildDir` and set
  `SUNNY_DISABLE_SCHEDULER=1` so only one fires schedules.
- **Friends' sandboxes (`sunny-boxes`):** members' shells, files and published apps run in small
  virtual machines owned by a separate service (`src/boxes/`, contract in
  `openspec/changes/friend-sandboxes/design.md`). Sunny asks for everything over a unix socket,
  `~/.sunny/boxes/api.sock`; apps answer at `https://<name>.snny.ai` through a listener on
  `127.0.0.1:8790`. Needs `/dev/kvm`. Without the service Sunny runs on and those tools say so.
  ```bash
  scripts/setup-boxes-service.sh            # install + enable; prints what this host still needs
  systemctl --user restart sunny-boxes      # deploy: sandboxes sleep, and wake when next used
  npm run cli -- boxes status               # also: stop, take-down, delete, backup, restore
  npm run test:boxes                        # the real thing, in a throwaway home; skips without KVM
  ```
- **Sendblue (manual, per host):** inbound iMessage only works once this host is reachable at
  a public HTTPS URL (devbox + Cloudflare tunnel here). Set the Sendblue project's **Receive**
  (inbound) webhook to `<DASHBOARD_PUBLIC_URL>/webhooks/sendblue` (this host:
  `https://snny.ai/webhooks/sendblue`) and the signing secret to
  `SENDBLUE_WEBHOOK_SECRET`. Health check: `/health`. Without the Sendblue env vars the
  service boots with the transport disabled (loopback/test mode) and warns loudly.

### Programmatic test channel (drive full turns without iMessage)

A second **loopback** channel for exercising the full pipeline (inbound → router → durable
turn-run → delivery) over HTTP — for tests, scripts, and agent-driven live verification. It runs
**alongside** Sendblue via `MultiChannelGateway` (routes by thread: `loopback:` threads → the test
channel, everything else → iMessage), so enabling it doesn't take iMessage down. Opt-in with
`SUNNY_TEST_CHANNEL=1` + a `SUNNY_TEST_SECRET`; default-off (production is the bare Sendblue
gateway, byte-identical).

```bash
# Deterministic turn (mock model — free, exact reply via the getTurnModel seam):
SUNNY_TEST_SECRET=<s> SUNNY_BASE_URL=https://snny.ai \
  node scripts/test-channel.mjs "ping" --say "pong"
# Real-model turn — prints Sunny's actual reply (drop --say):
SUNNY_TEST_SECRET=<s> SUNNY_BASE_URL=… node scripts/test-channel.mjs "what's a DE1?"
```

Endpoints (header `x-test-secret`): `POST /test/inbound {text, threadId?, modelResponses?}` →
`{cursor}`; `GET /test/outbound?threadId&afterSeq=cursor` → captured replies. Source:
`src/gateway/{loopback,multiChannel}.ts`, `server/routes/test/`.

## Web dashboard (read-only)

A **read-only** terminal-styled web dashboard served by the unified app (above) — a window
into Sunny's innards: memory (SUNNY.md / USER.md / topics), conversation (delivered text **and**
retained scratch) + keyword search, schedules & run history, and activity/health. It is
**observe-only** (no chat, no controls); no route mutates Sunny's state except its own auth.

- **Design system:** authored once in [`DESIGN.md`](DESIGN.md) (Google `@google/design.md`,
  GitHub Dark + monospace TUI). The Tailwind v4 theme is generated from it:
  `npm run design:lint` (repo check) and `npm run design:export` → committed `app/theme.css`.
- **Front end:** React + Vite + Tailwind v4 + a few Base UI primitives, source under `app/`
  (`app/main.tsx` is the SPA entry). Back end: Nitro routes in `server/routes/dashboard/` +
  the read-only data/auth layer in `src/dashboard/`.
- **Auth (iMessage-approval device pairing):** default-deny. An unknown device creates a
  pending request and the **owner is DM'd** a one-time approve link; tapping it lets the
  paired browser mint a signed, httpOnly, revocable session. Set `DASHBOARD_SESSION_SECRET`
  to enable it (the owner prompt is an in-process `send()` with a fixed, owner-only template).
  If it's **unset the dashboard is disabled** (default-deny) unless `DASHBOARD_DEV_OPEN=1`
  (local dev only — never on a tunnel-exposed host).

### Sharing the domain with apps

Members' apps live at `<name>.snny.ai`. Browsers treat those as the same site as `snny.ai`, so
`SameSite` cookies don't keep their pages away from the dashboard. `src/net/guard.ts` does, in front of
every request (`plugins/guard.ts`):

- **Anything but a read** (GET, HEAD, OPTIONS) needs `Origin` to be exactly the address being asked, or
  `Sec-Fetch-Site: same-origin`. New routes are covered by default. Exempt, by name in `EXEMPT`: the
  Sendblue and Slack webhooks, the app's `/mobile/api/`, `/test/inbound` and the job queue. None of them
  goes by a cookie.
- **A GET that has an effect** has to check `isSameOrigin` itself, as `auth/status` does (it signs in an
  approved browser). Exempt: `/cb/<token>` and `mcp/oauth/callback`, which a provider redirects to, and
  which need a token nobody can guess. The approve link only shows a button. `/s/<hash>` has no effect.
- **Hosts** under `snny.ai` other than `www` get a 421. The tunnel sends them to the boxes service
  (`SUNNY_BOXES_PORT`), so one arriving here is a mistake.
- **Cookies** are `__Host-`, which no other subdomain can set. On http://localhost they keep their plain
  names. No page can be framed, and no response allows another origin to read it.

## Signing in to the app

People sign in, or sign up, by typing their phone number and the code Sunny texts them
(`src/app-channel/signIn.ts`). A number Sunny hasn't seen gets a new `member` account; a known one
gets its existing account. Codes come from [Twilio Verify](https://www.twilio.com/docs/verify/api).

- **Set up:** set `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` and `TWILIO_VERIFY_SERVICE_SID` in
  `.env` (`DASHBOARD_SESSION_SECRET` is needed too, to sign the app's tokens). Without them
  `auth/start` and `auth/verify` answer 503.
- **Who can be texted:** mobile numbers in `smsCountries` in `~/.sunny/config.json`, by default
  `["US", "CA"]`. Caribbean numbers also start with +1 but cost far more, so they are refused unless
  listed (`"PR"`, `"JM"`, …). In Twilio, also limit Verify's Geo Permissions to the same countries and
  keep Fraud Guard on.
- **Limits**, kept in Postgres (`src/app-channel/signInLimits.ts`): per number, 3 texts in 10 minutes
  and 8 a day; per IP address, 10 an hour and 25 a day; for everyone together, 25 an hour and 75 a
  day. Five wrong codes and that number waits up to 10 minutes.

## Design

The full architecture lives in [`openspec/`](openspec/) — canonical capability specs in
[`openspec/specs/`](openspec/specs/), planned work in [`openspec/changes/`](openspec/changes/),
and the design history (proposals, design decisions, rejected alternatives) under
[`openspec/changes/archive/`](openspec/changes/archive/).

## Accounts

Everyone who uses Sunny has an account (`src/accounts/`, tables `accounts`, `account_identities`,
`thread_accounts`) and a role. **Owners** are the people in `config.json`; **members** sign up in the
app. Chats, history search, compaction, memory, tasks, apps, schedules, runs, media, push devices,
and time zone are private to one account, and that holds between two owners too. Owners share one
credential registry and one set of MCP servers (`configFor`). Each member can connect MCP servers of
their own, which nobody else's Sunny can use; members have no credentials.

An owner's shell and file tools work on this host, and a member's in their own sandbox
(`sunny-boxes`, above). `atWork` in `workflows/runShell.ts` is the one place that picks, by the
account's role at each call, and it has no fallback: with the sandboxes down, a member gets an error.
Members put what they build online with `app_publish`; anyone with the link can open it.

- Every run names its account. `scopeOf` / `accountOf` turn that into the account or throw
  `NoAccountError`; nothing falls back to the owner. Every tool step looks it up again.
- Queries and paths take the account: `store.recall(scope, …)`, `memoryPaths(config, scope)`,
  `listSchedules(db, accountId)`. Add a private thing the same way, and add it to
  `tests/isolation.integration.test.ts`.
- Memory is `state/memory/accounts/<slug>/`. Owners also share `state/memory/owners/` (how Sunny
  operates, and notes about this host). Until `sunny memory sort` has run with
  an approved list, both owners still read the older shared INDEX and topics. It runs once, with
  Sunny stopped; try `--dry-run` first. It backs `state/` up to `~/.sunny/backups/` and changes no
  original, and `sunny memory unsort` undoes it.
- **A member's share**, so that nobody fills the disk or holds up the rest: 5 GB of photos, videos and
  voice memos, 30 schedules and reminders (repeating every 15 minutes at most), and 200 memory topics
  of 50,000 characters. Owners have no such limits. Schedules due at the same time take turns by person.
- A schedule with no account is refused. The first start with accounts names one for each older
  schedule, so none stops.
- **Welcome** (`src/accounts/welcome.ts`): a member's first connection, or first message, sets
  `welcomed_at` and queues one turn in the same transaction. The hello has a fixed id, so it is sent
  at most once. If two tries of 15 seconds fail, Sunny says a plain hello instead.
- **Deletion** (`src/accounts/erase.ts`, `DELETE account`, members only): signs the devices out, stops
  runs and schedules, then erases. It picks up where it left off at startup and every 5 minutes. A member's
  sandbox and apps go too, or are retried while `sunny-boxes` is down. Add
  a new private thing there and to `tests/erase.integration.test.ts`. After changing it, or the
  workflow packages, run `tests/workflow/erasePostgres.workflow.test.ts` too (its header says how). Git history of the state repo,
  backups and Langfuse traces keep what they already have.

### Families

A family (`src/families/`) is the one way anything passes between accounts. Its members share notes
and the apps they choose, and can message each other through Sunny. Everything else stays private.
Membership is looked up at every use, so leaving ends access at once, even for a run in progress.

- **Joining.** People invite a phone number. The invite waits if it has no account, and the person
  inviting is never told whether it does. Anyone in the family can take it back. In chat, Sunny invites only a number that person typed.
- **Leaving** unshares that person's apps and cancels invites they sent. The last one out deletes the
  family and its notes (the state repo's history keeps them).
- **Notes** are `state/memory/families/<id>/`, an INDEX and topics like private memory. Runs get each
  family's INDEX in a note ahead of the conversation (`familiesNote`), and read topics with
  `read_topic`, which returns every copy of a name, labelled. Sunny writes there only when the person
  asks it to share something.
- **Home** (`fam_home`) is the owners' household, where `sunny memory sort` puts what was both of
  theirs. While only owners are in it, Sunny and its dreams keep household facts there unasked. Only
  an owner can invite to it, and only in the app. If anyone else joins, it becomes an ordinary family.
- **Others' words are data.** Messages passed on, family notes, app fields, and the names of people and
  families are quoted wherever a model reads them (`src/untrusted.ts`), and none are in the system
  prompt. A passed-on message is stored as its sender's (`store.appendRelay`), never as Sunny's. Use
  the same helpers for anything new that one person writes and another's Sunny reads.

## Capability model — authority × audience

Every agent run (a conversation turn, a delegated subagent, a fired schedule) is governed by two
orthogonal axes. **Authority says what a run may DO** — a set of grants, each mapping to a fixed
tool bundle through one shared builder (`grantTools` in `workflows/runShell.ts`; vocabulary in
`src/agent/audience.ts`). **Audience says who reads a run's final text** — its speech lane and
messaging verbs derive from who the run is for, never from a grant. Conversation turns hold a root
authority by thread type; spawned runs are endowed a `toolset` preset (`host` — the default —
or `readonly`), and the **effective authority is preset ∩ creator's root** (monotone
attenuation: a spawned run never exceeds its creator, and never holds the spawn grants).

### Authority: what a run may do

| Grant → tools                                          | Group root (owners) | Member root | Owner root | `readonly` preset | `host` preset |
| ------------------------------------------------------ | ------------------- | ----------- | ---------- | ----------------- | ------------- |
| `memory_read` → read_topic, recall_history             | ✅                  | ✅          | ✅         | ✅                | ✅            |
| `memory_write` → memory_write ¹                        | ✅                  | ✅          | ✅         | ❌                | ✅            |
| `file_read` → file_read, view_image                    | ❌                  | ✅ ⁵        | ✅         | ✅                | ✅            |
| `runs_read` → list_runs                                | ❌                  | ✅          | ✅         | ✅                | ✅            |
| `bash` → bash (+ credential injection)                 | ❌                  | ✅ ⁵        | ✅         | ❌                | ✅            |
| `file_write` → file_write, file_edit                   | ❌                  | ✅ ⁵        | ✅         | ❌                | ✅            |
| `credentials` → credential_manage                      | ❌                  | ❌          | ✅         | ❌                | ✅            |
| `mcp` → mcp_manage + live MCP tools                    | ❌                  | ✅ ⁶        | ✅         | ❌                | ✅            |
| `web` → web_search, web_fetch ³                        | ❌                  | ✅          | ✅         | ❌                | ✅            |
| `schedule` → schedule_create, cancel_run               | ❌                  | ✅          | ✅         | never ²           | never ²       |
| `dream` → dream_digest, dream_compact, dream_advance ⁴ | ❌                  | ❌          | ❌         | ❌                | ❌            |
| `delegate` → delegate_task                             | ❌                  | ❌          | ✅         | never ²           | never ²       |

¹ Only to the run's own account and, by the rules under "Families", its families; for owners also what
owners share. Tasks and the apps list ride
the memory grants in private runs.
² Anti-recursion: no preset contains the spawn grants, so no spawned run can schedule or
delegate.
³ Public internet only. Any server-side fetch of an address that a member, a model or a page chose goes
through `fetchPublic` in `src/net/publicFetch.ts`, never plain `fetch`. `readonly` runs don't get it:
they read untrusted text next to private data, and a fetched address can carry that data out.
⁴ The builtin dreaming schedule only.
⁵ In the member's own sandbox, never this host, with no credentials. `bash` also brings `app_publish`
and `photo_copy`, which puts photos from their chat in the sandbox without where they were taken.
⁶ A member's servers must use https, be on the public internet (`fetchFor` in `src/mcp/connect.ts`) and
need no saved key: the vault is the owners'. The sign-in callback asks a person to confirm whose Sunny
they are connecting.

What a stored schedule may do is checked again when it fires (`authorityNow`), against what its
account's role allows then.

Internal callers may endow bespoke grant lists (e.g. the builtin dreaming schedule holds
`memory_read, memory_write, dream`); rows store the resolved grants, so they stay
self-describing if presets change.

### Daily spending report

Every model call's billed cost is saved to `model_calls` as its response ends, with whose work it was
(`src/spend/record.ts`, under `OpenRouterLanguageModel`). Calls cut off before OpenRouter states a
cost are looked up later by generation id. OpenRouter's running total for the key is read hourly
(`spend_readings`); what it billed beyond what we recorded is shown as "Unattributed".

The builtin **spending** schedule (8:30am, owner's time zone, to the owner only) is a _code job_: its
file names one with `run:` and no model is involved (`src/scheduler/codeJobs.ts`). Each day's run is
claimed in `schedule_runs`, so a restart neither repeats nor loses it, and one more than two hours
late is skipped. `sunny spend report` prints the same message. It covers model calls only: not SMS,
web search billed elsewhere, local transcription, or other tools' own API keys.

### Dreaming, compaction & the `sunny` CLI (context lifecycle)

Every ~4 hours the builtin **dreaming** schedule (`agent/builtin/schedules/dreaming.md`, which holds
the procedure; `each: account`, `audience: nobody`) fires one scheduled run per account with something
new. It can reach only that account's chats and memory. It digests everything said since the account's
last dream watermark (`dream_digest`), folds durable facts into memory (USER/SUNNY/topic docs,
reconciling the topic↔INDEX linkage), and writes a **compaction summary** per busy
thread (`dream_compact`, which owns the validations — freshness margin, the
no-unanswered-message guard, monotonic boundaries). Window assembly then replays
[latest summary] + [verbatim post-watermark tail (~100k-token target)] instead of raw evicted
rows — raw history is never deleted or mutated, and stays one hop away via `recall_history`
snippets + `recall_expand`. The **`sunny` CLI** (`src/cli/`, run via
`npx tsx src/cli/index.ts …` over bash) is the generic repo-owned self-interaction surface:
capabilities that don't warrant native tools ship as tested subcommands documented by skills;
`dream digest|compact|advance --account <id>` are its first, the same code as the dream tools. Tables: `thread_compactions`, `dream_state`
(migration 0012).

### Audience: who reads a run's final text

One concept, three values (unified-voice-layer): a run's **audience** says who reads the text
it ends on, and everything else — its speech-contract prompt block, its silence sentinel, its
delivery routing — derives from it. **Only a `chat`-audience run (a conversational turn, minted
solely by the router) ever speaks to a human through the gateway**; every autonomous run is a
_reporter_ whose terminal text is an attributed report (`<label> (subagent|scheduled): …`)
mediated by the audience's conversation loop. A mailbox is named logically (`byPerson` — a
person's own conversation, resolved at delivery) or physically (`byThread` — a group or specific
conversation). All delivery rides ONE bus (`deliver` in `workflows/runShell.ts`).

| Audience           | Who reads it                                    | Typical run                                                 | Silence          | Mid-run channel                                   | `message`                                             | send_image                                             |
| ------------------ | ----------------------------------------------- | ----------------------------------------------------------- | ---------------- | ------------------------------------------------- | ----------------------------------------------------- | ------------------------------------------------------ |
| **chat(mailbox)**  | the thread's people (gateway)                   | conversation turn                                           | `<no-reply/>`    | text sent as it is written (`speechMode: direct`) | ✅ (people in their families; never groups)           | ✅                                                     |
| **agent(mailbox)** | the mailbox's conversation loop (report + wake) | subagent → parent thread; scheduled run → its person/thread | `<no-report/>`   | `<report>…</report>` blocks                       | scheduled: ✅ (own subject refused); subagent: ❌     | ❌ — media by path in the report; the relay turn sends |
| **nobody**         | no one — recorded in run history only           | maintenance/pipeline schedule (e.g. dreaming)               | n/a (structural) | —                                                 | ✅ (its only voice; people in its account's families) | ❌                                                     |

All run profiles carry their account's memory core in their prompt, and owners' the skills index, and every prompt
is capability-gated so a run is never told to use a tool it doesn't hold. Normative statements
live in `openspec/specs/tool-access/spec.md` (authority + messaging), `scheduling/spec.md`, and
`durable-execution/spec.md` — keep this section in sync with those.

These two axes fully determine a run's TOOLS. Two other things vary per run but are not
capability axes: **lifecycle** — the run-supply policy that decides when runs fire and how they
end (the router's perpetual per-turn runs vs. a subagent's spawn-once-report-back vs. the
scheduler's clock; steerability and the failure watchdog ride this axis), and **model/effort** —
a quality-cost dial (`sonnet` default for children, `opus` for scheduled runs) that never
changes what a run may do or say.

### When a background job goes wrong

Nobody watches a delegated job or a fired schedule, so the server does (`src/agent/babysitter.ts`,
rules in `runHealth.ts`, limits in `limits.ts`). Every minute it checks each running job:

| What it finds                             | What it does                                                                                |
| ----------------------------------------- | ------------------------------------------------------------------------------------------- |
| The run failed                            | Starts it again, briefed with what it already did. Twice at most, then Sunny is told.       |
| The queue lost the run                    | Puts it back; it resumes from its last finished step. If that changes nothing, restarts it. |
| A step hung for 15 minutes                | Cancels the run and restarts it.                                                            |
| A shell command has run for 20 minutes    | Leaves it alone and tells Sunny, who can cancel it (delegated jobs).                        |
| A delegated job has worked for 30 minutes | Asks it to report progress, change approach or wrap up. Repeats every 30 minutes.           |
| 4 hours in total                          | Cancels it and says so.                                                                     |

A model call that goes silent for 4 minutes fails and retries by itself, in conversations too.
Conversation turns have their own watchdog (`turnWatchdog.ts`).

### When a text fails to deliver

Sendblue reports each text's outcome later, by webhook (`src/gateway/deliveryTracker.ts`). If it says
the text was not sent, it is resent within seconds. If it says it timed out waiting for the status,
the text is usually still queued, so Sunny waits 15 minutes for it to arrive before resending;
resending sooner delivers duplicates. After four failed sends, history is marked "never delivered"
and the owner is told once. A late delivery of any copy cancels the resend and clears that mark.

## Capabilities

| Capability             | What it covers                                                                                |
| ---------------------- | --------------------------------------------------------------------------------------------- |
| `agent-memory`         | Files-first memory soul (git-able markdown) + Postgres recall + date-tagged temporal facts    |
| `messaging-gateway`    | Normalized channel abstraction; iMessage first (Chat SDK + Sendblue), behind a swappable seam |
| `durable-execution`    | Two-tier execution on Workflow DevKit; survives restarts                                      |
| `scheduling`           | Self-scheduling cron/one-shot jobs with anti-recursion + cost caps                            |
| `security-permissions` | Assume-compromise → gate consequences; approval tiers, blocklist, isolation                   |
| `credentials`          | 1Password Service Account; the LLM never sees secret values, only `op://` references          |
| `tool-access`          | Tool catalog with per-tool risk tiers + credential-reference whitelists                       |
| `agent-skills`         | `SKILL.md` standard; self-authoring + gated installs (`npx skills`)                           |
| `observability`        | OpenTelemetry (self-hosted), trajectories, budget metering, audit log                         |
| `subagents`            | Bounded, least-privilege delegation for context preservation                                  |

## Stack

TypeScript · Node LTS · Vercel AI SDK v7 (`claude-sonnet-5`) · Vercel Chat SDK · Vercel Workflow DevKit (`@workflow/world-postgres`) · Postgres (+ `pgvector` later) · 1Password (`@1password/sdk`) · OpenTelemetry.

---

_Design developed in OpenSpec explore mode. See the `bootstrap-sunny` change for the complete picture._
