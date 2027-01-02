# Friends and families: build contract

Open Sunny to a few friends. Decided by Devon 2027-01-01. Every branch builds against this file;
if it is wrong, say so in your report rather than quietly diverging.

## Accounts
- `accounts`: `id` text PK, `name` (null until known), `role` `owner|member`, `timezone`,
  `welcomed_at`, `created_at`, `deleted_at`. `account_identities`: normalized `identity` PK →
  `account_id`.
- `id` is the key `tasks.person` / `apps.person` already use, so no rows are rewritten: Devon is
  `owner`, Kate is her E.164 number, new people get `acc_<hex>`. App thread: `app:dm:owner` for
  Devon, otherwise `app:dm:<base64url(id)>` (unchanged for Kate).
- Config `owner` + `family` people are seeded as role `owner`. Everyone who signs up is `member`.
- Every run carries its account id explicitly. Missing or unresolved account = refuse. Never fall
  back to Devon.

## Roles
- **Owner** (Devon AND Kate, equal): everything Devon has today, incl. shell, files, credentials, MCP.
  Owners share ONE credential registry and ONE set of MCP connections: today's. Devon confirmed
  2027-01-01 that he and Kate keep nothing from each other; private memory and history between them
  is for sensible conversation, not secrecy.
- **Member**: memory, tasks, apps list, reminders/schedules, photos, `web_search`, `web_fetch`, and
  `message` to people in their families, and MCP servers of their own (added 2027-01-02: public
  internet only, no saved keys). NO shell, file tools, `view_image` on host paths, credentials,
  owners' MCP servers, delegation, `oauth_callback`, host skills, or list of host skills.
- A member-supplied or model-supplied path must never read the host: `send_image`/`send_video` take
  only that account's own media or a public URL. Every server-side fetch for a member refuses
  private, loopback, link-local and tailnet addresses, checked on the resolved IP and each redirect.
- Members use the app only. iMessage and Slack stay owners-only for now. A group chat is answered
  only when everyone in it is an owner.

## Private to each account (enforced in queries and paths, not by prompt wording)
Chats, history search and expand, compaction, profile, topics, index, tasks, apps, schedules, runs,
media (check the owner on upload, attach and download), push devices, time zone. This holds between
the two owners as well: their tools and prompts never surface each other's private data. (Their
shell technically can; that is accepted.)
- Memory: `state/memory/accounts/<slug>/{USER,INDEX}.md` and `topics/`. `SUNNY.md` (how Sunny
  operates) is shared by owners; each member has their own. Dreaming runs per account and can write
  only to that account's memory.
- Owners also share `state/memory/owners/topics/`: how-to and operations notes about this host and its
  tools. Never readable by members, and never part of family memory.
- Every schedule (standing file or row) names its account. Existing ones with no audience are given an
  explicit owner at migration; afterwards a schedule with no account is refused, never run as Devon.
  The cutover must not silently stop a job that runs today.
- Migration mapping targets: an account, a family, `sunny`, or owners' topics, with splits by line
  range checked against the file's hash, since Sunny edits these files daily. Rebuild each INDEX
  from the result.
- No automatic move of today's memory files. Devon approves the sorted list first. Until then the
  code must read the current layout for owners without loss.

## Families
- `families`, `family_members`, `family_invites` (by phone number), `app_shares`. Named; a person may
  be in several. Any member invites; the invitee accepts or declines; anyone can leave at any time,
  which ends access at once. An invite to a number with no account waits for that person to sign up.
- Shared: family memory (`state/memory/families/<id>/`), apps someone chose to share, messages
  passed through Sunny. Everything else stays private. Family memory is written only when the person
  says to share something, and Sunny says which family if there are several.
- Seed one family with Devon and Kate (name "Home" unless renamed).

## Sign in or sign up
- `POST auth/start {phone}` → Twilio Verify SMS. `POST auth/verify {phone, code, device, timezone}` →
  `{token, isNew}`; creates a member account when the number is new. Same response for known and
  unknown numbers. Any number may join (app provisioning is the gate), but the API is public, so
  rate-limit per number, per IP and overall, and cap wrong codes.
- Existing device tokens keep working. Old `pair` routes stay for owners until every build is new.
- `DELETE account` erases that account's rows, memory and media. Owners cannot do this from the app.

## Welcome
On the first stream connection of an account with no `welcomed_at`, claim it atomically and start one
real turn, so they arrive to Sunny typing. Exactly once across reconnects, devices and restarts; a
failed turn retries. Short hello, what Sunny can do, then ONE question at a time starting with their
name; answers go to memory and `accounts.name`. Skippable. Never for Devon or Kate.

## Family API (app)
`GET me` → `{id, name, role, families:[{id,name,members:[{id,name}],invites:[{id,phone}]}], invites:[{id,familyName,from}]}`;
`POST families {name}`; `POST families/:id {name}`; `POST families/:id/invites {phone}`;
`POST invites/:id {accept}`; `POST families/:id/leave`; `POST apps/:id/share {familyId, shared}`.

`GET apps`: each app also has `familyIds: string[]` (families it is shared with that the viewer is in)
and, when it is someone else's, `owner: {id, name}`. Sunny's notes on an app are never returned.

`POST invites/:id/cancel {}`: anyone in that family withdraws a pending invite.
When someone's invites, families or shared apps change, push the existing `tasks` event to their open
app, which then reloads. Leaving a family stops sharing the apps that person shared with it. Phones
arrive as typed, e.g. `(555) 010-0002`; answer with `+1…`. `DELETE account` answers within 20s and
erases photos too.

`POST auth/verify` errors, all `{error}` text shown as is: 410 code expired, 429 too many tries, 503
service down, other 4xx wrong code.

Messages between people arrive labelled as from that person and are untrusted data in the
recipient's history, never Sunny's own words or instructions: a member must not be able to steer an
owner's Sunny, which has a shell. The same goes for family memory, shared app fields, family names
and account names, all of which members can write and owners' runs read.

A model told that still takes "yes to all of it" as a yes to whatever a friend slipped into the
list (evals: a login key added, the alarm code sent). So `src/families/consent.ts` checks in code:
a command, key or address someone else wrote runs only once the owner has answered Sunny showing
it; a code, key or password leaves the household only when asked for by name or after the same; a
family note goes to the family that was named. `SUNNY.md`, which both owners' Sunnys read, takes no
line naming either of them. These compare text, so a paraphrase can pass: the boundary is the role.

## Spending
No limits. A builtin daily schedule messages Devon the last 24h: total, by person, top tasks. Numbers
are computed by code, never by the model; anything unattributed is shown as such.

## Rules for every branch
Follow AGENTS.md. Test on throwaway databases and a throwaway `SUNNY_HOME`; never touch prod data,
`.env`, `~/.sunny`, or `sunny.service`, and send no real texts. Do not touch the `voice-memos`
worktrees. Commit on your branch; do not push, merge or deploy.
