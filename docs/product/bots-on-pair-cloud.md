# Bots on Pair Cloud

Status: spec, 2026-12-01. No implementation. Builds on [Bots](./bots.md),
[Bots: cloud sessions](./bots-cloud-sessions.md), [Bots: session models](./bots-session-models.md)
and the [Pair Cloud plan](./cloud/README.md).

## Problem

A bot (the user's "Chief of staff", for example) lives in the Pair Mac app's bundled server. Its
record, memory, jobs and chat are rows in the Mac's `statev2.sqlite`. Its brain runs as a thread on
the Mac, and every timer that wakes it runs in that server process. When the Mac sleeps, shuts down
or goes offline, the bot stops: no wake-ups, no answers to its sessions, and no replies to the
user, even for work already running on Pair Cloud. The user wants bots that keep working 24/7.

Bot sessions can already run on Pair Cloud ([cloud sessions](./bots-cloud-sessions.md)). The bot
steering them cannot. This spec moves the bot itself.

## Summary

- **Recommendation: a bot is hosted by exactly one server. For a 24/7 bot, that is the team's Pair
  Cloud.** The bot's rows, chat and brain move there in one explicit **Move to Pair Cloud** step:
  a one-way copy, after which the Mac copy is paused and kept as the way back.
  Its sessions become ordinary cloud threads on the same server. The Mac becomes a client of that
  bot, like the phone. The bot has no second copy and nothing to sync.
- The brain needs somewhere to run on a server that refuses local work. We recommend a small
  **bot machine** with no repository (option H1 below). That is the main engineering decision this
  spec leaves open.
- Work that needs the Mac (local-only repos, unpushed edits, dotfiles, `~/rcode` scripts, Slack
  tokens kept on the Mac) is **parked and handed to the user** in v1. It is never silently run in
  the cloud. Later, the Mac can **pull** parked work when it is online, so the cloud never has to
  call the Mac.
- A cheap stopgap that needs no code: run an ordinary (not cloud-only) Pair server on an always-on
  host and create the bot there (option C).

## 1. How bots work today

### Runtime (`apps/server/src/bots/`)

| Piece                                                                        | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ---------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`BotService`](../../apps/server/src/bots/BotService.ts)                     | Bots, jobs, sessions, Asks, notes, events, the client snapshot and its change stream. Wakes go out on an in-memory `PubSub` (`:296`). **`create` refuses on a cloud-only server** with "Bots need a machine to run on; this server is cloud-only." (`:500-505`).                                                                                                                                                                                                                                                                                |
| [`BotStore`](../../apps/server/src/bots/BotStore.ts)                         | Plain CRUD over six tables from [`107_Bots.ts`](../../apps/server/src/persistence/Migrations/107_Bots.ts): `bots`, `bot_jobs`, `bot_sessions`, `bot_asks`, `bot_notes`, `bot_events`. Each row is a `data_json` value. Bots are **not** event-sourced; only the home thread and session threads are orchestrated threads.                                                                                                                                                                                                                      |
| [`BotHome`](../../apps/server/src/bots/BotHome.ts)                           | Creates the bot's hidden project, rooted at `<stateDir>/bots/<id>` (`:182`), and its home thread with `workspaceStrategy: { type: "root" }` and full access (`:222-235`). Writes `AGENTS.md` (the [persona](../../apps/server/src/bots/botPersona.ts)) and a Claude `.claude/settings.json` that denies Bash, Edit, Write, NotebookEdit, WebFetch, WebSearch and subagents (`:41-49`). Batches wakes for `BOT_WAKE_BATCH_MS` (3 s) in memory and delivers them as a `message.dispatch` with a random `commandId` (`:247-276`). |
| [`BotWatcher`](../../apps/server/src/bots/BotWatcher.ts)                     | Follows local session threads through `engine.streamDomainEvents`, which **starts at the latest sequence** with no replay (`Orchestrator.ts:17698-17702`). Sends wakes for finished, failed, usage-limit, asked and taken-over sessions. A 60 s quiet sweep and a 30 s escalation sweep run on top. The escalation marks are in memory ([`botThreads.ts`](../../apps/server/src/bots/botThreads.ts)).                                                                                                                                                      |
| [`BotSessions`](../../apps/server/src/bots/BotSessions.ts)                   | Launches sessions through `ThreadMessageIntake.launchThread`, with a **random** `commandId` for local launches (`:553`) and a derived `clientRequestId` for cloud ones (`:403`). Already handles a cloud-only host: `cloud` becomes an ordinary sandbox launch on the same server (`:515-531`).                                                                                                                                                                                                                                                |
| [`BotCloudSessions`](../../apps/server/src/bots/BotCloudSessions.ts)         | Polls cloud sessions over the link every 15 s (settled ones every 60 s). Level-triggered against persisted `reportedRunId` and `reportedRequestIds`. A cloud is marked unreachable after 3 minutes of failures (`:40-44`), and the server then opens a "Can't reach" Ask.                                                                                                                                                                                                                                                                       |
| [`BotRotation`](../../apps/server/src/bots/BotRotation.ts)                   | Past 150k tokens (`T3CODE_BOT_SESSION_TOKEN_BUDGET`), the bot gets one flush turn, then a fresh provider session **seeded from stored state**: its brief plus the chat's last 30 messages (`:30-58`). So the bot already survives losing its provider session.                                                                                                                                                                                                                                                                                  |
| [`botBrief`](../../apps/server/src/bots/botBrief.ts), [`botRecall`](../../apps/server/src/bots/botRecall.ts) | The brief (capped at `BRIEF_TOKEN_CAP` = 16k) is read every turn from the DB. Recall searches earlier chat, job requests and reports, answered Asks and notes.                                                                                                                                                                                                                                                                                                                                               |

**Tools** ([`tools.ts`](../../apps/server/src/mcp/toolkits/bots/tools.ts),
[`handlers.ts`](../../apps/server/src/mcp/toolkits/bots/handlers.ts)), home thread only:

- **Planning and memory:** `bot_brief`, `bot_learn`, `bot_forget`, `bot_recall`.
- **Jobs:** `bot_job_create`, `bot_job_update`.
- **Sessions:** `bot_start_session` (local, or `cloud` through a link), `bot_session_message`,
  `bot_session_respond`, `bot_session_reclaim`.
- **Questions for the user:** `bot_ask`, `bot_ask_resolve`.

The home thread also has every T3 tool (`t3_thread_read`, `orchestrator_capabilities`, and so on).

### How the user's chat is delivered

The bot's chat is its home thread, rendered by `ChatView`. Clients read the bots snapshot per
environment over `bots.subscribe`
([`client-runtime/state/bots.ts`](../../packages/client-runtime/src/state/bots.ts)) and the chat
through the ordinary thread subscription.

- **Web and desktop** show bots from the **primary environment only**: the sidebar
  (`SidebarBots.tsx:305`), the `/bots` route (`routes/_chat.bots.tsx:12`), the command palette's bot
  entries (`CommandPalette.tsx:533`) and notifications (`BotNotifications.tsx:20`). In the Mac app,
  that is the Mac.
- **Mobile** already lists every linked server's bots (`BotsScreen.tsx:46`).
- **Notifications** for Asks and finished jobs are **client-side only**: browser or desktop
  notifications from an open web client (`BotNotifications.tsx`). Both server push paths skip bot
  threads (`MemberPushNotifier.ts:569-570`, `AgentAwarenessRelay.ts:556`). So with the Mac off, a
  bot's question reaches nobody unless they open the Inbox.

### Pair Cloud and the link

- **One always-on, cloud-only server per team** (`T3CODE_CLOUD_ONLY`), running on an always-on
  Linux VM under systemd with `Restart=always` (`cloud/bootService.ts`). The user's own instance is
  a GCE VM in `asia-south1-a` on `0.1.7-pair.39`. This spec's session ran there.
- **Nothing runs on the server itself.** `ThreadLaunchService.launch` refuses any non-`cloud` launch
  on a cloud-only server (`ThreadLaunchService.ts:1830`). Projects must be Pair Cloud checkouts of
  a github.com repo (`ProjectService.ts:230`). There is **no scratch or no-repo machine**.
- **Machines sleep.** Idle sleep is 60 min on Docker and 20 min on per-hour drivers. A settled
  machine sleeps at once on Docker. Sleep keeps no memory, but provider homes stay on the kept disk.
  A machine asleep 14 days is destroyed ([04 Sandbox lifecycle](./cloud/04-sandbox-lifecycle.md#2-idle-policy-and-wake-triggers),
  `packages/shared/src/sandbox.ts:20-23`). Caps: GCE 20, Agent37 5, Docker `max(1, NCPU/4)`.
- **The link goes Mac → cloud only.** It is an OAuth MCP client session that expires after 30
  days, with no refresh (`EnvironmentAuth.ts:93`, `PeerLinks.ts:463`). "Pair Cloud never reaches
  back to your Mac" (`docs/user/outside-agents.md:203`). On a cloud-only server `agentLinks` is
  always empty (`PeerLinks.ts:577`). This environment has no links.
- **Reachability.** A link probe counts as failed after 3 s on loopback or 10 s otherwise
  (`PeerLinks.ts:48-53`). Clients reconnect with jittered backoff capped at 5 minutes
  ([connection runtime](../internals/connection-runtime.md)). The bot's cloud follower turns
  sustained failure into "Can't reach" ([cloud sessions](./bots-cloud-sessions.md#failure-cases)).
  The user reports drops several times a day.
- **Credentials.** Members connect provider accounts (Claude setup token or API key, Codex) and
  GitHub on Pair Cloud. "The Mac's own logins can't serve a cloud machine"
  ([decisions](./decisions.md#provider-accounts)). Machines get credentials in memory from an
  allowlist. Git gets a one-hour GitHub App token for the thread's repo, or the owner's own token.
  Every machine process also gets the team's `sandbox.env` and its project's `sandboxEnv`
  (`contracts/settings.ts:1104`), with secret references resolved by `SecretResolver`
  (`SandboxProcessEnvironment.ts:223-227`).
- **Push.** A cloud-only server pushes to members through Expo from its first member. A push carries
  a thread title, never message text ([decisions](./decisions.md)).

## 2. Every dependency on the Mac

| Dependency                                          | Where it lives today                                                                                                                                                                                      | On Pair Cloud                                                                                                                                                                                  |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Bot rows, chat, memory                              | `~/.t3/userdata/statev2.sqlite`, the six `bot_*` tables plus the home thread's event stream                                                                                                               | Moved (section 4)                                                                                                                                                                              |
| Brain process and its home folder                   | Provider CLI on the Mac, cwd `<stateDir>/bots/<id>`, with Claude deny rules on disk                                                                                                                       | Needs a place to run: options H1–H3                                                                                                                                                            |
| Timers: wake batching, quiet, escalation, rotation  | Fibers in the Mac's server (`forkParked`); a sleeping Mac runs none of them                                                                                                                               | Run on the always-on server; must survive restarts (section 7)                                                                                                                                 |
| Local projects and worktrees                        | Mac paths; sessions get worktrees under `~/.t3/worktrees`                                                                                                                                                 | Only projects whose origin is on github.com, matched by origin. Local-only repos and unpushed edits are not there                                                                             |
| "No project" jobs (dotfiles, local DB, this Mac)     | Scratch folder on the Mac                                                                                                                                                                                 | No equivalent: the work is about the Mac                                                                                                                                                       |
| `gh` and GitHub auth                                | Settings token, GitHub App sign-in, `GH_TOKEN`, or the keychain `gh` login (`GitHubRequestPolicy.ts:216`)                                                                                                 | Per-repo App token or the member's connected GitHub. `GH_TOKEN` is reserved                                                                                                                    |
| Provider instances and model proxies                | `providerInstances` in `settings.json`; `~/.claude`, `~/.codex`; proxies as instance env vars such as `ANTHROPIC_BASE_URL`                                                                                | Member provider accounts on the cloud (Claude and Codex only). `ANTHROPIC_BASE_URL`, `CLAUDE_CONFIG_DIR` and `CODEX_HOME` are reserved, so a Mac-side proxy does not carry over                |
| Bot model defaults                                  | `bot.models.{brain,worker,reviewer}` hold the **Mac's** instance ids                                                                                                                                       | Must be remapped to the cloud's instances at move time, never guessed ([session models](./bots-session-models.md))                                                                             |
| Slack tokens                                        | **Not in the repo.** Pair has no Slack integration. Whatever Chief of staff posts to Slack goes through the user's own scripts and tokens on the Mac                                                       | A project `sandboxEnv` secret on the scripts' project (section 6)                                                                                                                              |
| `~/rcode` scripts, e.g. the Chief-of-staff triage job | **Not in the repo** and not visible from Pair Cloud. Presumably run by a session or a scheduled task on the Mac                                                                                          | Only reachable if the scripts live in a git repo the cloud can check out                                                                                                                       |
| Scheduled tasks                                     | `scheduled_tasks` in the Mac's DB, polled every 5 s in-process. A `fixed_time` run missed by more than 10 min is **skipped** (`Schedule.ts:73`); a late `interval` run fires once                       | Pair Cloud runs scheduled tasks on its own server. Tasks have no bot target today: `projectId` plus an optional `threadId`                                                                     |
| Notifications                                       | Client-side only, from an open web or desktop client                                                                                                                                                      | Needs server push for bot Asks and finished jobs                                                                                                                                               |

Footnote: `ChiefOfStaffCleanup.ts` deletes `<stateDir>/chief-of-staff` at startup. That folder
belonged to an earlier, removed feature, not to a bot named Chief of staff, whose home is
`<stateDir>/bots/<id>`. A move must not reintroduce that path.

**Confirm with the user before P2:** the exact list of Chief of staff's duties that touch Slack,
`~/rcode` or local files. Pair can't see them from here, and section 2 is only as complete as that
list.

## 3. Target architecture options

### A. The bot moves wholly to Pair Cloud (recommended)

The bot is hosted by Pair Cloud. Its rows live in the cloud's DB, its home thread is a cloud
thread, and its sessions are cloud threads **on the same server**. The Mac, the web app and the
phone are clients of it.

- **Sessions need no link.** `BotSessions` already launches `cloud` sessions natively on a
  cloud-only host when the bot passes `cloud`. Without it, `BotSessions` picks `root` or `worktree`,
  which `ThreadLaunchService.ts:1830` refuses there. So on a cloud host every session defaults to
  the `cloud` strategy (section 5). `BotWatcher` follows them through the same server's domain events, so
  `BotCloudSessions`, the 15 s polling and "Can't reach" drop out of the bot's own work. The link
  drops the user sees several times a day stop affecting the bot.
- **One writer.** Nothing syncs. That keeps decision 1 of the cloud plan: the servers never sync.
- **Costs:** a home for the brain (below), a move flow, multi-environment bots on web and desktop,
  server push, and an answer for Mac-only work.

Where the brain runs is the open engineering question. The cloud refuses local work and has no
machine without a repo.

| Option                                  | How                                                                                                                                                                                                         | For                                                                                                                         | Against                                                                                                                                                                                                                          |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **H1. Bot machine, no repo** (recommended) | A new sandbox workspace kind with no checkout and no mirror, size `small`, one per bot. `BotHome` writes the persona and deny rules through the `WorkspaceHost` on every boot. The brain reaches `bot_*` tools through the runner's MCP forward, as any cloud thread does | Keeps "every agent runs in a machine". The brain can't touch the server's env, DB or other members' credentials             | New code in `CloudPreparation` and the sandbox record. A cold start on the first wake after idle sleep. A sleeping bot's machine must not hit the 14-day destroy rule, or must rebuild cleanly (it can: rotation reseeds from rows) |
| **H2. Bot home repo**                   | A private GitHub repo per user (such as `<user>/pair-bots`) registered as a normal Pair Cloud project. The home thread is a cloud thread in it                                                               | No new sandbox kind. Could ship first                                                                                       | The user creates and owns a repo just to host a chat. The GitHub App must cover it. The brain's machine can push to it. Same cold-start and sleep issues as H1                                                                  |
| **H3. Brain on the server host**        | An exception to decision 1: a home thread runs in `<stateDir>/bots/<id>` on the cloud server, as on the Mac. Claude brains only, since only Claude enforces the deny list                                    | No machine, no cold start, nothing to provision. Smallest diff: drop the `create` refusal and special-case the launch gate  | A provider CLI with a shell on the control-plane host, which holds every member's tokens and the DB. Claude deny rules are configuration, not a sandbox, and other brains have only the persona. Breaks a decision the cloud plan is built on |

**Recommendation: H1.** Use H2 as a P1 stopgap only if H1 slips. Reject H3 unless the maintainer
explicitly accepts the control-plane risk.

**What H1 must define, because the existing rules assume a repo-backed machine:**

- **Caps.** A bot machine sits outside the running-machine caps, with at most one per bot, and cap
  pressure never sleeps it. Otherwise a bot whose sessions fill the cap can't wake to handle what
  they report. Docker's default cap is `max(1, NCPU/4)` (`DockerComputeDriver.ts:958-962`), which
  is 1 on a small VM, so brain and session could never run together.
- **Disk retention.** The destroy sweep removes a disk only once the mirror holds every attached
  branch, and a bot machine has no mirror. Its rule is explicit instead: nothing on its disk is
  authoritative, because the rows are on the server, so the sweep may destroy it after the normal
  14 days asleep. The next wake provisions a fresh machine, and `BotRotation` seeds a fresh
  provider session from rows.
- **Environment.** The bot machine gets the brain's provider credential and the team's
  `sandbox.env`, like every machine (`SandboxProcessEnvironment.ts:223`). It has no project, so it
  gets no project `sandboxEnv` and no git credential. Settings should keep saying that the team env
  reaches every machine.
- **A project.** The home thread needs a project id, because the launch, `schedule_task` binding
  (only when the task's project is the calling thread's, `OrchestratorMcpService.ts:1991-1993`)
  and Inbox routing all read one. H1 uses a **synthetic per-bot project** with no checkout, which
  `CloudPreparation` and `PairCloudProjects` learn to skip, rather than a new `workspaceKind`. This
  is decided in P1, because P3's scheduled duties depend on it.
- **Idle rotation is unchanged.** The idle flush fires about 3 minutes after a turn (cache expiry
  minus `FLUSH_LEAD_MS`), well inside the idle window, so it never wakes a sleeping machine.
  Turning it off would make the next real wake pay for an uncached flush first.

**Keeping the brain warm.** A home thread's machine follows the normal idle rules, so without
help it sleeps once its turns end and the idle window passes. During active work that means a cold
start whenever sessions report more than an idle window apart. So `BotWatcher` renews the existing
**viewer lease** idle input ([04](./cloud/04-sandbox-lifecycle.md#2-idle-policy-and-wake-triggers),
6-minute leases) on the bot machine while any of the bot's sessions is working or waiting. That
keeps the pure idle decision reading the same in-memory leases it reads today, not bot rows. Once
all sessions settle, the lease lapses, and the machine sleeps after the driver's idle window.

- Wakes during active work are warm.
- The first message after a quiet night pays one cold start.
- The client says "Waking <bot>…" in the header status line while the home machine is `waking`.
  The message is queued as any message is, because the chat never waits.

P1 measures cold-start time on the user's driver before this is final.

### B. The Mac stays primary, with cloud failover

The bot lives on the Mac. Pair Cloud keeps a replica and takes over while the Mac is unreachable.

- **Needs:** a host lease the Mac renews over the link (say every 30 s, with an epoch as a fencing
  token), replication of the six bot tables, and a replica of the home thread's history. On top of
  that, a takeover when the lease lapses, and a hand-back that merges whatever the cloud did
  (notes, jobs, Asks, chat turns) into the Mac's copy.
- **For:** local-only work keeps running locally while the Mac is up. The bot stays "on the Mac" in
  the user's mind.
- **Against:**
  - Two writers, so conflict rules for every row and two divergent chats (two event stores). That
    breaks the cloud plan's "the servers never sync".
  - **Link drops several times a day would each trigger a failover**, so the bot flaps between hosts
    exactly when the link is bad. A longer lease delays real failover.
  - The cloud can't reach the Mac to hand back, so the Mac must pull and merge on every wake.
  - Sessions started by the cloud side are cloud threads the Mac then follows over the flaky link.
  - It is the largest build here, for the least reliable result.
- **Rejected.**

### C. Stopgap: an always-on personal Pair server

Install an ordinary Pair server (not `--cloud-only`) with `t3 service install` on an always-on host:
a small VM or a Mac mini. Create the bot there. Bots work on such a server today, unchanged. Its
sessions run in local worktrees on that host, or on Pair Cloud through a link as now.

- **For:** zero code, and available this week. The bot has a real machine for "No project" jobs,
  scripts and tokens, so `~/rcode` and Slack tokens can simply be installed there.
- **Against:**
  - A second environment to run, update and back up.
  - Agents run unsandboxed with that host's credentials.
  - The link to Pair Cloud is still one-way and still drops.
  - The bot is not where the team's cloud is.
  - The Mac app shows that host's bot only once web and desktop list bots across environments
    (P1's client change). Mobile shows it already.
- **Offered as the user's choice for now, not as the product.**

### Recommendation

Build **A with H1**. In P2, give Mac-only work a "parked" state. Consider a Mac pull-runner later,
by demand. If the user wants 24/7 before P1 lands, option C works today.

## 4. State and data

### Where things live after the move

Everything lives on the hosting server: the `bot_*` rows, the home thread (chat history, as an
orchestrated thread), and the bot's session threads. `bot_recall` reads the same tables, so it
works unchanged on what was copied.

### The move: a one-way copy, then archive

The move is started on the Mac, because only the Mac can call the cloud. It is small on purpose:
one user, usually one bot.

1. **Save notes first.** The Mac runs the bot's existing flush turn (`BotRotation`'s "save
   anything you will still need with `bot_learn`"). So what the chat taught the bot is in its
   notes before anything is copied.
2. **Preflight.** List what can't move:
   - running local sessions;
   - open jobs whose project has no matching github.com origin on the cloud (resolved by origin,
     as `PeerForwarding.resolveProject` does);
   - "No project" jobs;
   - model defaults with no matching cloud instance.

   The user picks a cloud provider instance for each role. The brain is picked from the cloud's
   `orchestrator_capabilities`, so the user decides whose account pays. Running local sessions
   must settle first, or the user detaches them into Threads, as Delete bot does. The cloud bot
   can't follow a Mac thread, because the link is one-way.
3. **Copy** over the link, staged and claimed like Continue in cloud
   ([`cloudMove/`](../../apps/server/src/cloudMove/)):
   - the bot record (name, face, charter, instructions, limits, remapped models);
   - all notes;
   - open Asks;
   - open jobs (remapped to cloud projects; unmatched ones arrive `parked`, section 5);
   - the last 30 chat messages.

   Session rows travel only for sessions **already on that cloud**
   (`session.cloud.environmentId` = target). They become native sessions there, since the thread
   id is already the cloud's. The import is idempotent by the Mac's `botId`, so a retried copy
   upserts instead of duplicating.
4. **Seed.** The cloud creates the home thread and seeds it as `BotRotation` seeds a fresh
   session: brief plus the copied messages. Its first wake reads "[Pair] You moved to <label>.
   Running here: … Parked (needs the Mac): …", and the bot's first message says so.
5. **Archive on the Mac.** Once the cloud confirms, the Mac bot is paused and gains `movedTo:
   { environmentId, botId }`. Its sidebar row says "Moved to <label>" and opens the cloud bot. Its
   old chat stays readable on the Mac. If the confirmation is lost, the Mac bot stays paused with
   **Retry**. A retry upserts, so it never makes a second cloud bot.

**What doesn't come across:** chat older than the last 30 messages, finished jobs and old
`bot_events`. The notes carry the memory. Older chat remains on the Mac. Imported, searchable
history would be the first thing to add if `bot_recall` misses it in practice.

**The way back** is cheap, because nothing was deleted:

- **Resume on this Mac** unpauses the Mac bot, which clears `movedTo`, and pauses the cloud bot.
  If the link has expired (30 days, no refresh) or the cloud can't be reached, the Mac bot still
  resumes. The cloud bot stays active until the user pauses it from the cloud's web app. That is
  the expected "Also active" case below, not an error.
- Work the cloud bot did since then is not copied back. The Resume dialog says so and lists the
  cloud bot's open jobs, which keep running there.
- A full reverse copy waits until someone asks for it.

**Link mechanics.** Link tokens work only on `/mcp` (`EnvironmentAuth.ts:91`), so each step is a
named cloud MCP tool for the link, each needing more than read-only access:

- `bots_import` (stage and claim the copy, idempotent by the Mac's `botId`);
- `bots_pause` and `bots_resume` (for Resume on this Mac);

All three are fenced to the caller's own member id. They are server methods on `BotService`, so a
later UI or CLI uses the same path.

**Migration from the local DB.** The six tables already exist on every server that ran migration
107, the cloud included. `data_json` rows gain optional fields (`movedTo`, a job's `parked`), which
need no migration. The new wake queue (section 8) is one new table, so P0 ships one migration.
`BotEventKind` and the job status are contract literals (`contracts/bots.ts`), so `parked` is a
contract change that web and mobile follow.

### Both sides running

Each bot has one active host. The copy on the other side is paused, and a paused bot takes no
turns of its own (existing behavior), so two brains never steer the same work.

The one way to get two active copies is to resume the Mac bot without pausing the cloud one (the
cloud unreachable at that moment, say). Then they are two separate bots that share a name and a
past, each with its own sessions. No rows sync, so nothing conflicts at the data layer. The Mac
shows "Also active on <label>" until one is paused. Option B would need a real merge here, which
is part of why it is rejected.

## 5. Sessions

**Cloud bot, cloud sessions.** With `cloud`, `bot_start_session` on a cloud-only host already
launches a cloud thread on the same server (`BotSessions.ts:515-531`). Without it, the strategy is
`root` or `worktree`, which the launch gate refuses there (`ThreadLaunchService.ts:1830`), and a
job with no project calls `ensureScratchProject` (`BotSessions.ts:489`), which a cloud host also
refuses. So on a cloud host:

- every session takes the `cloud` strategy, and the `cloud` argument only picks `baseRef` and
  `branch`;
- a job with no project, or whose project has no cloud checkout, is created `parked` (below) and
  starts nothing.

The machine and size are the server's default. Caps apply: at a cap the machine waits in
`admission`, and the wake says "waiting for a free machine" rather than failing. The bot machine
itself is outside the caps (section 3). The consent rule stays: cloud machines spend money, and "Anything that spends
money" is a default check-with-me limit. On a cloud host every session is a cloud session, so
**the move itself is the user's standing consent** for the bot's default machine size. The persona
says so, and the move dialog states it.

**Work that needs the Mac.** It can't run on Pair Cloud: local-only repos, unpushed edits, "No
project" jobs about the Mac, `~/rcode`, and tokens kept on the Mac.

- **P2: park and hand over.**
  - `bot_job_create` takes `where: "mac"`, or the bot sets it when a project has no cloud
    counterpart. The job is `parked`: it starts no session, and it shows in the sidebar and the
    brief as "Needs your Mac".
  - The bot tells the user once: "**Clean up .zshrc needs your Mac.** I can't reach it from Pair
    Cloud. Open Pair on your Mac and press Run there, or tell me to skip it."
  - **Run on this Mac** appears on the job row in the Mac app only. It launches a local thread
    with the job's task text and marks the job `handed-off` with that thread's link. The cloud bot
    doesn't follow it; the user reports back in the chat, or the job stays handed off.
  - Unpushed edits: the persona's rule stays ("if the work depends on local changes, run it
    here"), so the bot parks the job and suggests the user push or use Continue in cloud
    ([portable handoffs](../user/portable-handoffs.md)), which moves uncommitted changes.
- **Later, by demand: the Mac pulls.** Should the bot reach the Mac when it's online? **Yes, but
  only by the Mac pulling**, never by the cloud calling in.
  - The Mac's server, which already holds a link, long-polls a new cloud MCP tool for that bot's
    parked Mac jobs. This is the CI self-hosted-runner pattern
    [cloud sessions](./bots-cloud-sessions.md#patterns-we-follow) already cites, with the roles
    the right way round this time.
  - It launches them locally and pushes state back through the link (`bot_mac_report`). The cloud
    then turns that state into the same wakes `BotWatcher` sends.
  - This keeps "Pair Cloud never reaches back to your Mac". It is a real build (a follower in the
    other direction, takeover detection, stop forwarding), so it waits for evidence that parking is
    too painful.

## 6. Secrets and credentials

| Credential                  | Rule                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Brain's provider account    | The owner's Pair Cloud member account (setup token or API key), chosen at move time. Brain turns spend it 24/7: every wake is a turn. The bot machine gets that credential in memory, plus the team's `sandbox.env` that every machine gets, and no project env.                                                                                                                                                                                       |
| Sessions' provider accounts | Unchanged: each session's `modelSelection` names its instance, checked at launch ([session models](./bots-session-models.md)).                                                                                                                                                                                                                                                                                                                          |
| GitHub                      | Sessions: per-repo App token or the owner's connected GitHub, as for any cloud thread. **The brain's machine gets no git credential at all.** It has no repo under H1 and needs none; under H2 its token covers only the bot-home repo.                                                                                                                                                                                                                  |
| Slack                       | Pair has no Slack integration, and needs none. The cloud already layers a project's `sandboxEnv` into every machine process of that project, with secret references resolved by `SecretResolver` (`SandboxProcessEnvironment.ts:223-227`). So the Slack token is a secret reference in the **scripts' project's** `sandboxEnv`, and only threads in that project see it. Not the team `sandbox.env`, which reaches every machine. No new mechanism. |
| `~/rcode` scripts           | Move into a private GitHub repo, so they become a Pair Cloud project and get its credential rules. Anything that must stay on the Mac becomes a `where: "mac"` job.                                                                                                                                                                                                                                                                                     |

**Least privilege and security concerns:**

- **Slack.** Prefer a Slack app **bot token** (`xoxb`) with only `chat:write` to named channels and
  the read scopes triage needs, over a user token (`xoxp`), which can do anything the user can. A
  full-access agent in the session can read any secret it is given, so the scope is the real
  boundary. The Settings copy says so, as it does for GitHub tokens today. The scripts' repo should
  be private to the owner, because every thread in that project, a teammate's too, gets the token.
- **Prompt injection.** A 24/7 bot reads more untrusted text (issues, Slack messages, PR comments),
  and its sessions run with full access. Keep the existing rule: the brain does no work, and
  sessions get only their own project's credential. Check-with-me limits stay instructions, not
  locks, as in [Bots](./bots.md#not-in-v1). The spec doesn't add enforcement, but notes that cloud
  machines narrow the blast radius versus the Mac: no keychain, no home directory, a per-repo
  token.
- **Disk.** A bot machine's kept disk holds transcripts and the provider home. It is treated as
  sensitive and deleted on destroy, as every machine's disk is (decision 10).
- **The link** is used only for the move, and later the Mac pull. Run on this Mac is a client
  action on the Mac's own server. The move needs more than read-only access (Continue in cloud's
  rule), and the import is fenced to the caller's own member id.
- **Outside agents** linked to Pair Cloud see the bot's home and session threads as they see any
  thread they can open. The `bot_*` tools stay home-thread-only, so no outside agent can steer
  the bot.

## 7. User experience

- **Creating a bot on the cloud from the Mac.** The New bot dialog targets the primary
  environment today. When more than one connected environment advertises `botHosting`, it gains a
  "Runs on" choice ("This Mac" or "<label> · keeps running when this Mac sleeps"), defaulting to
  the primary. Mobile's one-tap create uses the environment the Bots tab section belongs to.
- **Where the user talks to it.** The bot's chat is a thread on Pair Cloud, so any client connected
  to Pair Cloud reaches it with the Mac off:
  - Pair Cloud's own web app on the team domain;
  - the Mac app, which connects to both servers;
  - the phone, which pairs with Pair Cloud.
- **Web and desktop list bots from every connected environment**, as mobile already does. Four
  surfaces move off `usePrimaryEnvironmentId`: `SidebarBots`, the `/bots` route, the command
  palette's bot entries and `BotNotifications`. Rows are grouped under an environment label only
  when there is more than one. The shared derivation goes in `packages/client-runtime`, so web and
  mobile don't each grow a copy.
- **Notifications.** The cloud server pushes bot Asks and finished or stopped jobs to the owner's
  devices through `MemberPushNotifier` (today it skips bot threads entirely). Following the push
  rule, a push carries the bot and session names ("Atlas needs you · Rate limit threads API"),
  never the question text. A device that is showing the bot gets no push.
  - **Mobile** handles a new deep link to the bot's chat (`BotHome` screen, scrolled to the Ask's
    turn).
  - **Desktop** keeps its client notifications. With two hosts connected, `BotNotifications`
    skips any bot whose environment pushes, so a phone and a Mac don't both ring for one Ask.
- **Wake-ups** are unchanged: fold labels, one message per turn, quiet turns merged.
- **Handover, as the user sees it:**
  1. ⋯ → **Move to Pair Cloud…** on the Mac shows the preflight. It lists what moves, what stays
     on the Mac (parked), the brain's provider account and the machine cost line.
  2. During the move, the bot row shows "Moving to <label>…" and the composer is disabled with
     that text. It takes seconds: no machine work happens until the first turn.
  3. After the move, the Mac's row says "Moved to <label>" and opens the cloud bot. Its first
     message says what moved and what is parked. The old chat stays readable on the Mac.
  4. A failed move leaves the Mac bot paused with **Retry** and **Cancel**. Cancel resumes it.
- **Reverse states:** Resume on this Mac (section 4); pause and resume either copy; unpark a job
  (Run on this Mac, or Skip).
- **Mobile.** No Move action in v1. It is started on the Mac, which is the only side that can call
  the other. Mobile shows the parked state as row text.

## 8. Reliability

A bot on the cloud server takes the link out of its own loop. What remains:

- restarts: every upgrade restarts the server and interrupts runs;
- client disconnects;
- outbound side effects.

### Wakes survive restarts

Today a wake is lost if the server stops during the 3 s batch window, or if a session ends while
the server is down:

- `streamDomainEvents` starts at the latest sequence;
- the batch is held in memory;
- so are the escalation marks (`botThreads.ts:42`) and the pending-request map
  (`BotWatcher.ts:479`).

The fix applies to every host, the Mac included:

- **Level-triggered local sessions, like cloud ones.** Persist `reportedRunId` and
  `reportedRequestIds` on every `BotSession`, not only `cloud`. A reconcile sweep at startup, and
  inside the existing 60 s quiet sweep, diffs each live session against them. The event stream
  stays the fast path, and the sweep catches what it missed.
- **Make escalation derived, not remembered.** Delete the in-memory `BotEscalations` set. A
  session request counts as escalated when it is pending and older than `BOT_ESCALATE_AFTER_MS`
  (or the bot is paused), read from the projection's request `createdAt`. `dueEscalations` is
  already time-based, and the Inbox check (`InboxService.ts:244`) uses the same function. So a
  restart can't lose an escalation. The pending map is rebuilt from the projections' pending
  requests at startup.
- **A persisted, batch-keyed wake queue** in a new `bot_wakes` table (one migration). It is kept
  out of `bot_events`, because the client snapshot carries the newest 300 events per bot
  (`BotService.ts:343-355`), and a 24/7 bot's wakes would push real activity out of it.
  1. A wake is written as a row (`batchId: null`, `deliveredAt: null`) before it is published.
  2. When the 3 s window closes, the batcher stamps the window's rows with a new `batchId` in one
     `BotStore` write.
  3. It dispatches the `message.dispatch` with `commandId` and `messageId` **derived from that
     `batchId`**.
  4. Then it sets `deliveredAt`. Delivered rows older than a day are pruned.

  These are two transactions in two stores (`BotStore`, then `EventSink`), and nothing pretends
  otherwise.

  At startup:

  - rows with a `batchId` but no `deliveredAt` are redispatched under the same `batchId`, and the
    orchestrator's command receipt dedupes a dispatch that already committed;
  - rows with no `batchId` form a new batch.

  A new wake never joins a stamped batch, so a redispatch always has the same id.

### Tool calls are idempotent by job, not by run

`RestartContinuation` doesn't replay the interrupted turn. It sends a new message
(`message:restart-continuation:<sourceRunId>`, `RestartContinuation.ts:191,311`), which starts a
**new run**. So a key built on the home run id changes on a rerun, and that includes the cloud
path's current `clientRequestId` (`BotSessions.ts:403`). Keys come from the bot's own state
instead:

- **`bot_start_session`:** the launch `commandId` is derived as `bot-session:<jobId>:<title>` on
  **every** path. That includes the local launch, which a cloud host also uses for its cloud
  strategy (`BotSessions.ts:553`); the link path's `clientRequestId` (`:403`) is derived the same
  way. `addSession` runs only after the launch commits (`:585-593`), so a restart between the two
  leaves no row. A title check alone would then launch again; the command receipt is what dedupes
  the launch itself. The title check (a job's session with that title that is `working` or
  `waiting` is returned) stays as the read path. P0's test restarts between the launch and
  `addSession`. Starting a deliberate second session
  needs a different title, which the persona already gives replacements ("… (retry)").
- **`bot_job_create`:** an open job of this bot with the same title is returned, not duplicated.
- **`bot_ask`:** an open Ask on the same job with the same question text is returned.

### At-most-once replies to Slack

Pair can't make an outside API idempotent, and a rerun session turn reruns its script. A script
can't call Pair's MCP tools either. So the ledger lives in the destination itself:

- The script tags each post with a deterministic key in Slack message metadata, for example
  `triage:2026-12-01:#ops` (the scheduled run's date and channel).
- Before posting, it reads the channel's recent history for that key and skips if it is there.
- The post and its record are the same Slack message, so there is no window where one exists
  without the other.
- A duplicate needs two concurrent runs of the same duty, and a scheduled task runs one at a time.

This needs no Pair change. P3 confirms the Slack API supports metadata on post and in history
reads. A Pair-side claim ledger is the fallback only for a destination that can't be read back.

### Other failure modes

- **Client link drops.** The bot's state reaches the client again through the snapshot on
  reconnect. A message typed while disconnected follows ordinary thread behavior. P0 checks that
  the composer resends with the same `commandId`, so the receipt dedupes it. That is not bot
  work, but a 24/7 bot is reached from phones on bad networks far more.
- **The bot machine fails to wake.** The home run fails with "Machine failed". The wake rows stay
  undelivered, so the next wake or sweep retries them. The server also opens one Ask: "<bot> can't
  start its machine: <reason>. Retry". The bot can't report its own failure, so the server does,
  as it already does for an unreachable cloud.
- **Upgrades.** `t3 drain` waits for running agents, and bot turns are short. Undelivered wakes
  wait in `bot_events` until the new version starts. `RestartContinuation`'s three-in-a-row cap
  applies to the home thread like any thread. Past it, the next wake starts a fresh turn anyway,
  so no exception is needed.

## 9. Cost and ops

These are estimates from the repo's docs, to be measured in P1.

- **Pair Cloud server:** already always-on. Bots add six small tables and one sweep. No new
  server.
- **Bot machine (H1):** `small` is 2 vCPU / 4 GB on Docker, boat and Agent37, and e2-standard-2 on
  GCE. It is awake only while the bot has live work, plus the idle window.
  - Agent37 lists about $0.006 an hour for Small, so roughly $4–5 a month even always on.
  - boat lists `small` at $0.018 an hour, billed per second and nothing while stopped
    ([m8-boat](./cloud/implementation/m8-boat.md#18-cost-and-limits)), so about $13 a month even
    always on.
  - On Docker it costs memory on a box the team already pays for.
  - GCE pricing isn't in the repo. Measure it on the user's project before P1 ships.
- **Brain tokens:** the real cost. Every wake is a turn that reads the brief (capped at 16k tokens)
  plus a cached prompt. P1 measures a week of the user's current local bot (turns per day, tokens
  per turn, from `RunMetrics`) before the move dialog quotes anything. On a subscription account
  the cost is usage-limit headroom, not dollars.
- **Sessions:** unchanged from today's cloud sessions, one machine per session at the default
  size.
- **Ops:**
  - Bots ship in the server release, with no separate deploy.
  - The cloud advertises a `botHosting` capability flag. Clients show Move only when it's present,
    which is the version-skew rule between the auto-updating Mac app and a pinned Pair Cloud.
  - The bot machine runs the runner bundle served by the server, like any machine. An upgrade
    reaches it on its next boot.
  - Backups: [Pair Cloud's guide](../user/pair-cloud.md#back-up-hourly) recommends hourly backups
    of `~/.t3`. If the user's instance follows it, a restore loses at most an hour of notes and
    chat. Confirm that it does before P2 copies the bot over.

## 10. Rollout

| Phase                         | Scope                                                                                                                                                                                                                                                                                                                       | Done when                                                                                                                                                                                                              |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **P0. Restart-safe bots** (Mac and cloud) | Level-triggered local sessions; rebuilt escalation and pending state; the batch-keyed wake queue; job-keyed idempotency for `bot_start_session`, `bot_job_create` and `bot_ask`. Tests extend `BotWatcher.test.ts`, `BotHome.test.ts` and `BotSessions.test.ts`: a restart inside the batch window, a session ending while the server is down, a restart-continuation rerun of a launch | Killing the server mid-batch and mid-turn loses no wake, sends none twice and starts no duplicate session, shown by tests that fail on `feat/pair`. Useful even if nothing else ships |
| **P1. A bot born on Pair Cloud** | The H1 bot machine (or H2 if H1 slips), with its synthetic project, cap exemption, retention rule and keep-warm lease. The `create` refusal lifted behind a `botHosting` flag, with a "Runs on" choice in New bot. Persona and session-footer edits for a cloud host (no "on this machine", parked jobs; `BotSessions.ts:492`). `cloud` as the default strategy and `parked` for unmatched jobs on a cloud host. Bots across environments on web and desktop (sidebar, `/bots`, palette, notifications). Server push for Asks and finished jobs, with the mobile deep link. "Waking <bot>…". Measure cold start and a week of brain tokens | The user creates a new bot on Pair Cloud from the web, gives it a job, closes the Mac, and gets a push on the phone when it is done. They answer a question from the phone with the Mac off |
| **P2. Copy a bot to Pair Cloud** | Flush turn, preflight, one-way copy (record, notes, open Asks, open jobs, last 30 messages), archive with `movedTo`, Resume on this Mac. Run on this Mac for parked jobs | Chief of staff arrives with its notes, open jobs and open Asks. Its first cloud message lists what moved and what is parked. Resume on this Mac brings back the Mac copy and pauses the cloud one |
| **P3. Duties off the Mac** | `~/rcode` in a private repo as a Pair Cloud project. The Slack token as a secret reference in that project's `sandboxEnv`. Metadata-keyed posts in the scripts. The triage job recreated as a scheduled task **bound to the bot's home thread** (what `schedule_task` already does when the home thread calls it, `OrchestratorMcpService.ts:1991-2016`), so each run arrives in the chat and the bot starts the session and reports. On an always-on server the 10-minute missed-run skip no longer bites | The triage job runs at its fixed time for a week with the Mac off. It posts to Slack once per run, including across a forced server restart, and the bot reports each run in chat |
| **Later. Mac pull-runner** | The Mac pulls parked jobs when online and reports state back | Built only if parked jobs pile up in practice |

Each phase gets one integrated pass in a real client (web, then mobile) per the repo's verifying
rules. P0 and P1 are server-heavy, so their proof is tests plus a runtime transcript.

## 11. Open questions

**Product decisions for the user:**

1. **Which option?** A (recommended), or C now as a stopgap while A is built?
2. **Bot home:** H1 (a machine without a repo, recommended), H2 (a private bot-home repo you own),
   or H3 (the brain on the cloud server host, cheapest but against the cloud's isolation rule)?
3. **Mac-only work:** is parking with "Run on this Mac" enough, or do you want the Mac pull-runner
   on the plan?
4. **Slack:** should Chief of staff post as you (user token) or as a Slack app (bot token, least
   privilege)? Is keeping that token as a secret in the scripts' project on Pair Cloud acceptable?
5. **`~/rcode`:** may those scripts move into a private GitHub repo so cloud sessions can run them?
   Which of them touch only this Mac?
6. **The triage job:** run it through the bot (a scheduled task bound to its chat, so the bot
   reports each run, recommended), or keep it as a plain scheduled task that starts a session
   on its own? [Bots](./bots.md#not-in-v1) left schedules out of v1, so the first is a small
   product change.
7. **Push text:** may a bot Ask's push include the question, or keep to the rule of names only?
8. **Spend:** which provider account pays for the brain 24/7, and what monthly machine budget is
   acceptable before the bot should ask?
9. **After a move,** should the Mac's paused copy stay as a "Moved to <label>" row (recommended,
   it is the way back), or disappear from the Mac's sidebar?
10. **Is one-way enough?** The recommended move copies notes, open work and the last 30 messages,
    not the full chat. Resume on this Mac does not bring the cloud's work back. Is that
    acceptable for v1?

**Engineering questions:**

- Cold-start time of a `small` bot machine on the user's driver, and whether keep-warm is enough.
- Which driver the user's Pair Cloud runs. The cap and idle numbers in section 3 differ per driver.
- H1's shape: the spec picks a synthetic per-bot project over a new `workspaceKind`, because
  scheduled-task binding and Inbox routing read a project. `CloudPreparation` and
  `PairCloudProjects` both assume a github.com origin, and the P1 design confirms both can skip a
  checkout cleanly.
- Whether the composer resends an unacknowledged message with the same `commandId` (section 8).
- How a cap-exempt bot machine is counted in the server's 30-machine capacity target.
- Slack message metadata as a dedupe check: confirm the API supports what P3 assumes.

## 12. Risks

- **Cold starts make the bot feel slow** on the first message after idle. Mitigation: keep-warm
  while work is live, and an honest "Waking…" status.
- **Brain spend grows quietly,** because 24/7 means more wakes. Mitigation: measure in P1, show the
  account in the bot header, and keep quiet turns cheap (no message).
- **Parked jobs pile up** if most of the user's work is Mac-only. That would argue for C or the
  pull-runner, and P2's numbers will tell.
- **A secret given to a full-access session is readable by it.** Least-privilege tokens are the
  only real control, and the Settings copy must say so.
- **Fork drift.** New code stays in `bots/` and `sandbox/`, with small edits to upstream files, per
  the cloud plan's fork hygiene.
- **Scope creep.** Teams of bots, harness-enforced limits and a cloud → Mac link stay out of scope.
