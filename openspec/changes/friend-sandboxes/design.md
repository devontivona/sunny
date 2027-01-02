# Friends' sandboxes and apps: build contract

Members get a shell, files, and apps they can put online, all on this machine. Decided by Devon
2027-01-02 after a trial (microsandbox 0.8.7). A hobby project: prefer the simple version. If this
file is wrong, say so in your report rather than quietly diverging.

## Shape
- **`sunny-boxes.service`**: its own process and systemd user unit, code in `src/boxes/`. It owns every
  sandbox and serves friends' sites. Separate from `sunny.service` because VMs live in the cgroup of
  whoever starts them: Sunny restarts often and must not take apps down, and the unit's
  `MemoryMax`/`CPUQuota`/`CPUWeight` is what keeps friends from starving Sunny.
- Sunny talks to it over a unix socket (mode 0600) in the runtime dir. Nothing listens on the LAN.
  No Sunny secret is in its environment: no `.env`, model keys, database or tokens.
- `microsandbox` is pinned to exactly 0.8.7 and imported only in `src/boxes/vm.ts`, behind our own
  small interface, so that it can be swapped (gVisor is the fallback). `MSB_HOME` is under the
  runtime dir. If boxes is down or KVM is missing, tools answer with a plain error; Sunny runs on.

## Workshop: one per member
- Named from the account id, never from anything typed. Made on first use, `detached`, 2 CPU, 2 GB,
  10 GB disk (deleted files don't shrink it on the host, so count the whole cap). Stops after 10 idle
  minutes; the next command wakes it. At most 4 awake at once; others wait, then get a clear error.
- Network: microsandbox's default (internet yes; host, LAN, tailnet, other sandboxes no), plus SMTP
  blocked. Never widen it. Port 80 to a blocked address answers 403 `network_policy_denied` from the
  proxy: test for the body, not for whether it connects.
- Nothing from the host is mounted in, and no secret goes in.

## Tools
- Members get `bash`, `file_read`, `file_write`, `file_edit`, `view_image` with the same names and
  inputs as owners', minus `credentials`. In `workflows/runShell.ts` the account's role picks where
  they run, in one place: owner = host (unchanged), member = their workshop. A member must have NO
  path to the host versions: a missing role, account or workshop refuses, never falls back.
- File tools run inside the box, so a symlink there resolves there. Bytes that come out (images,
  `send_image`) are untrusted: size-capped and type-checked like an upload.
- Members still have no credentials, MCP, host skills or `delegate_task`. They get a short built-in
  guide to building and publishing. `hostToolOverride` must keep covering evals.
- Groups, scheduled runs and dreaming: scheduled runs of a member may use their workshop; dreaming not.

## Publishing
- Tool `app_publish {name, dir, start?, app_id?}`: a static folder, or a server (`start`, listening on `$PORT`).
  It COPIES the folder out of the workshop into the app's own sandbox (1 CPU, 512 MB, 3 GB), so
  work in progress never breaks the live app. `/data` in it persists across publishes. It then adds
  or updates the row in `apps`. Republish replaces; if the new one doesn't answer, keep the old one live.
  At most 10 apps a member. `app_write` opens to members for their own apps (rename, remove = take down).
- Apps are **public** to anyone with the link, always. Sunny says so when it first publishes one.
- Address: `https://<name>.snny.ai`, one label only (Cloudflare's free certificate covers one level).
  Names `[a-z0-9-]{3,40}`, unique, first come; keep a reserved list (www, api, app, admin, mail, login,
  auth, sunny, dashboard, status, ...). A taken name gets a suggestion. Deleted names stay held 30 days.
- The boxes service has an HTTP listener on loopback for these hosts ONLY. The tunnel sends `*.snny.ai`
  there, never to Sunny's port. Unknown name = plain 404. WebSockets and streaming pass through.
- Apps stop after 15 idle minutes; a request wakes one (about 2s), with one wake for simultaneous
  visitors. Cap awake apps at 8, body size, and requests per app. Strip `cf-*` and forwarded client IPs.

## Sharing a domain with the dashboard
Apps on `*.snny.ai` are same-SITE with the dashboard, so `SameSite` does not protect it from them. Before the
wildcard is routed:
- Dashboard session and pending cookies become `__Host-` (Secure, Path=/, no Domain) so that an app can't plant
  one. Read the old name once and reissue, so nobody is signed out.
- Every state-changing dashboard route requires `Origin` to be exactly Sunny's own (or
  `Sec-Fetch-Site: same-origin`); same for any GET with an effect. OAuth callback and webhooks are exempt by name.
- `frame-ancestors 'none'` on the dashboard. No CORS for subdomains. The app proxy drops any `Set-Cookie`
  that has a `Domain`.

## Account deletion, limits, oversight
- Deleting an account destroys its workshop and apps, and retries if boxes is down.
- Owners can list, stop and take down any workshop or app: `npm run cli -- boxes ...`. The daily spending text
  gets one line: disk used, apps live, anything that hit a limit.
- Backups: nightly copy of each app's `/data` and each workshop's home, last 3, under the runtime dir.

## App (iOS)
"+" works as it is. Nothing else changes there.

## Rules for every branch
Follow AGENTS.md. Work in your own worktree, test with a throwaway database, `SUNNY_HOME` and `MSB_HOME`. Never touch
production data, `.env`, `~/.sunny`, `sunny.service`, the tunnel, DNS or Docker containers. At most 3 sandboxes awake
while testing, inside `systemd-run --user --scope -p MemoryMax=6G -p CPUQuota=400%`. Remove the ones you make.
Commit on your branch; do not push, merge or deploy.
