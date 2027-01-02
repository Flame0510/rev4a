# Rev4a Architecture — Design & Vision

> **Status:** Active — `main` branch
> **Last updated:** 2026-12-14
> **Goal:** Transform Rev4a from a monitoring dashboard into a central orchestrator for a distributed multi-container agency.

---

## 1. Why Multi-Container?

### Current state (single container + dashboard)

```
┌─────────────────────────────────────────────┐
│  openclaw-core (1 container)                │
│                                             │
│  Rev4a (Next.js + daemon + SQLite)        │
│  OpenClaw runtime + systemd                  │
│  Subagents via sessions_spawn (same process)│
│  3+ agent workspaces (ops, prometheus, …)   │
│                                             │
│  ⚠️ 4 CPU, 15 GB RAM shared                 │
│  ⚠️ Single Node.js event loop               │
│  ⚠️ Everything competes for CPU/IO          │
└─────────────────────────────────────────────┘
```

**Pain points:**
- CPU-bound processes (ESLint, builds, daemon polling) compete
- Single event loop saturated by too many Node tasks
- Single SQLite WAL under concurrent load
- Impossible to use frameworks other than OpenClaw (Hermes, OpenCode)

### Target vision: Rev4a as orchestrator

```
┌────────────────────────────────────────────────────────────────┐
│  DOCKER HOST                                                   │
│                                                                │
│  ┌──────────────────┐  ┌──────────────────┐  ┌──────────────┐ │
│  │ rev4a-control  │  │ agent-argus      │  │ agent-atlas  │ │
│  │ (orchestrator)   │  │ (OpenClaw: Ops)  │  │ (OpenClaw:   │ │
│  │                  │  │                  │  │  Development)│ │
│  │ • Dashboard UI   │  │ • Session pool   │  │ • Session    │ │
│  │ • Config DB      │  │ • 2 CPU limit    │  │ • 2 CPU      │ │
│  │ • Docker socket  │  │ • 4 GB RAM limit │  │ • 4 GB RAM   │ │
│  │ • Auth gateway   │  │ • skills (ro)    │  │ • skills (ro)│ │
│  │ • Provider proxy │  │ • repos (rw)     │  │ • repos (rw) │ │
│  └────────┬─────────┘  └────────┬─────────┘  └──────┬───────┘ │
│           │                     │                    │         │
│  ┌────────┴─────────┐  ┌────────┴─────────┐  ┌──────┴───────┐ │
│  │ agent-prometheus │  │ agent-hermes     │  │ agent-future │ │
│  │ (OpenClaw: CRM)  │  │ (Hermes Agent)   │  │ (OpenCode?)  │ │
│  └──────────────────┘  └──────────────────┘  └──────────────┘ │
│                                                                │
│  ┌──────────────────────────────────────────────────────────┐  │
│  │ SHARED VOLUMES                                           │  │
│  │ • ~/.config/rev4a/shared/shared-skills → all agents (ro) │  │
│  │ • /docker/shared-repos  → shared project repos           │  │
│  └──────────────────────────────────────────────────────────┘  │
│  └──────────────────────────────────────────────────────────┘  │
└────────────────────────────────────────────────────────────────┘
```

---

## 2. Current Architecture (as of 2026-08-28)

### What's already been implemented

**Container separation:** `openclaw-atlas` already runs as a standalone container with `AGENT_ID=atlas`, discovered dynamically by Rev4a. This proves the container-per-agent model works.

**Credentials vault:** The `/credentials` page stores third-party service tokens in `credentials.db` and delivers them to the agents they are switched on for, through OpenClaw's secret store and skill config. Provider API keys live separately in `provider-keys.json`, managed from the Gateway UI.

**Container management UI:** The `/containers` page lists all Docker containers, running or stopped, with status, image, IP and ports, and opens a web terminal into any running one. Fully functional. Each running container's CPU, memory and processes are on its row, with a link to its charts on `/system`, which also shows the machine's CPU, RAM and disk.

**Workspace API:** File tree explorer and editor for the agent containers with real-time reads (no caching), via `docker exec` with argv arrays (no host shell). Paths are confined to `/root/.openclaw/workspace` after `..` and symlinks, saves are atomic and exact, errors carry real HTTP statuses. The pure helpers (id and path checks, argv builders, the save script, parsers) are `lib/workspace-fs.ts`. The host ("Local") workspace is gone and `REV4A_WORKSPACE_ROOT` is ignored.

### What's in place but needs refinement

| Feature | Status | Notes |
|---|---|---|
| Credentials (UI + API) | 🟢 Implemented | SQLite, no encryption yet |
| Container page | 🟢 Functional | Lists all containers, web terminal (xterm.js, no proxy needed) |
| Agent creation wizard | 🟢 Implemented | One-click create with model/template selection |
| Provider proxy | 🟢 Implemented | Agents route through Rev4a provider gateway |
| Shared volumes | 🟢 Implemented | Skills + repos mounted on all agents |
| Central Oracle DB | 🔴 Not started | Events are per-container |
| Auto-registration | 🔴 Not started | New containers must be manually added |

---

## 3. Components (Target Architecture)

### Dashboard framing protection

`next.config.mjs` applies `X-Frame-Options: SAMEORIGIN` to `/:path*`, covering
dashboard pages and API responses. Same-origin framing remains available for the
Workspace PDF preview. The workspace SVG response keeps its existing sandbox CSP.

Next.js 16.4.6's `sendResponse` keeps an already configured CSP and skips a route's
CSP, rather than combining the policies. A global framing-only CSP would therefore
discard the SVG sandbox; CSP changes must preserve that route policy. This behavior
was verified offline with Next's response sender, without opening a listener.

`node scripts/test-security-headers.mjs` checks the configured header rule and the
npm package's test/fixture exclusions without a running server or an npm subprocess.

`next.config.mjs` sets `images.unoptimized` so the Next.js image optimizer endpoint
returns HTTP 404. The dashboard does not use `next/image`.

### 3.1 Rev4a Control Plane

The central container, running the Next.js dashboard + orchestration API.

**Responsibilities:**
- Web dashboard (Next.js, port 3740)
- REST orchestration API to spawn/stop/restart agents
- AI Provider Gateway (proxy for OpenAI, Anthropic, Groq, etc.)
- Centralized credential management
- Docker socket access for container management
- SQLite DB for cross-container event monitoring
- **First-run wizard** — setup flow at `/wizard`; completion is recorded in `<data dir>/data/wizard.json` and read through `GET /api/wizard/status`

**Volume mounts (target):**
```
/path/to/rev4a/data                   → /data (persistent)
/var/run/docker.sock                  → /var/run/docker.sock
~/.config/rev4a/shared/shared-skills  → /data/.openclaw/shared-skills (ro)
/docker/shared-repos                  → /data/repos (rw)
```

**Rev4a System Rules** (`rev4a-rules/AGENTS.md`):
- Versioned in the repo, deployed to `~/.config/rev4a/shared/rev4a-rules/` on every `rev4a serve` start
- Mounted read-only into every agent at `/root/.openclaw/workspace/.rev4a/AGENTS.md`
- Delivered to Claude and GPT sessions through the bundled `agent-guidance` plugin where available
- Uses the `bootstrap-extra-files` hook (glob `.rev4a/*.md`) until the plugin has loaded the rules
- Immutable by agents — enforced by the `:ro` mount
- See `lib/agent-setup.ts` for the centralized volume + config guarantee logic
- **Waiting for a new container** uses `lib/agent-readiness.ts`. Create uses
  `waitForCreatedGateway()` with a 300 s window on every host and checks the
  container state separately through the Docker CLI (same engine as `docker run`) for
  exits, active restarts, and a missing container. It accepts a
  running Gateway that has recovered and logs its restart count. On failure it
  saves the Gateway's last output to a private file (`lib/agent-create-wait.ts`) before
  cleanup and, on timeout on Linux, reads the host CPU counters over 1 s; container
  snapshots only rank the busiest. The wait looks for
  `/startupz` to report `started` (503 while starting or draining, a non-JSON 200 or no
  answer mean "not yet"). A Gateway that refused readiness — one that found a legacy
  session store and wants `doctor --fix` — answers 200 on `/health` while draining, so
  `/health` is never accepted as "ready": it would let callers configure an agent that
  is still migrating. Do not reimplement the wait in
  a route. The single attempt is `probeGateway()` (`ready` = 200 + `started`; `starting` = 503; `no_answer` = no HTTP code at all: refused, timeout, truncated; `unexpected` = any other HTTP answer, such as a 200 without `started` or a 404; `error` = the `docker exec` itself failed), the one
  place the `/startupz` rule lives. Recreate and other callers poll it through `waitForGatewayReady()`. `GET /api/agents/gateway`
  (`lib/gateway-status.ts`) calls it once per running container for the Agents page (async, at most 4 probes at a time), and
  `open-control-ui` calls it once before redirecting and refuses only on a real 503 inside the budget (`blocksOpen()`), never for a container with `RestartCount > 0`. `lib/gateway-status.ts` keeps a
  module-level cache keyed by container id and `StartedAt`: `ready` for 60 s, `starting` or no
  answer for 2 s, `error` never, one shared in-flight probe per container. `lib/gateway-state.ts` is the pure
  decision (`stopped` / `starting` / `ready` / `not_ready` / `unknown`; `starting` for a 503 or no answer, `not_ready` after 10 minutes, `unknown` for `unexpected` and `error`). The 10 minutes count from a per-container anchor (`nextStartAnchor()`, memory only), not from Docker's `StartedAt`, which every restart-policy restart resets: it moves only on a manual restart or start (the restart count drops, or is 0 with a new start time) and is cleared when the Gateway is ready, so a crash loop ends in `not_ready`. A container Docker lists as `restarting` is not probed and counts as running with `no_answer`. After a Rev4a restart a container with `RestartCount` 0 is anchored at its `StartedAt` again (same clock); a policy-restarted one gets a new 10 minutes. A loop whose Gateway is ready for a moment in each run clears the anchor every time and never reaches `not_ready` (known limit). The page and the route block Open in the same cases: a 503 inside the budget, `RestartCount` 0, a readable start time.
- **The model catalogue** is read only through `lib/model-catalogue.ts`:
  `loadModelsConfig()`, `loadOfferedModels()` (enabled after overrides, provider has
  a key), `isModelOffered()` (enforced by the proxy and the assistant) and
  `catalogueStatus()`. A failed read of `models.config.json` falls back to the last
  good copy and never deletes overrides.
- **The model data has three files and three scripts.** `models.config.json` is curated by
  hand (identity, `enabled`, `deprecated`, and an optional `info` block for what no API
  publishes: the vendor's size claim, benchmarks, the docs link, notes).
  `model-pricing.json` and `model-details.json` are **generated** by
  `npm run refresh:pricing` (`scripts/refresh-model-pricing.mjs`): prices from OpenRouter
  (cache rates included; direct vendors' prices by hand from their pricing pages),
  and per model the description, architecture and benchmarks from OpenRouter plus the size,
  weight mix, licence and dates from the Hugging Face card. Two scripts back the curation
  of `info`: `npm run info:suggest` (`scripts/model-info-suggest.mjs`) prints the candidate
  facts from a card, and `npm run info:verify` (`scripts/model-info-verify.mjs`) refuses a
  proposal the card does not support — evidence per field, every benchmark value under the
  column that names this model. `GET /api/models/details` merges the three files for the
  details modal (`docs/dev/GATEWAY.md`).
- **Agent images and OpenClaw versions.** `lib/agent-versions.json` lists the supported
  OpenClaw versions, newest first, with the model `input` list for each; the server reads
  it through `lib/agent-versions.ts`, the `rev4a` CLI with `require`. The provider sync
  takes each agent's own list (`containerVersion()`: image tag, else the entrypoint's
  `.last-version` file), so an agent on an older supported release is never sent an
  `input` value it would reject — one unknown value discards the whole generated
  catalogue. Two or three versions are supported at a time. A version that leaves the window moves to
  `retired` in the same file: it is no longer downloaded, created or updated to, but agents on it keep
  working, can be updated, and a recreate or a rollback to it still pulls its image. The dashboard marks
  them (`versionRetired`). A rollback whose target is in neither list is refused up front (`startAgentRollback()`) instead of restoring a
  volume on a version this build cannot run. `lib/agent-images.ts`
  lists local `openclaw-agent-base:<version>` images through the Docker API, reads an
  agent's version (image label or tag, else `openclaw --version` in the container, cached
  per Docker container id and image id, falling back to name + image id without a
  container id; successful exec answers expire after 10 minutes, failed answers after
  5 minutes; only metadata is cached per image id), reads the
  registry tag list over HTTP (cached 10 min), pulls a version and resolves the image
  a recreate uses. Create takes the newest supported version downloaded under its version
  tag; recreate uses the agent's own version. Recreate and
  edit select images from metadata only (including inspection by image id); an image
  without a version label or tag keeps its current image id regardless of exec output.
  Failed or inconclusive image or version-tag inspections keep that id too; only a
  confirmed missing version tag permits tagging the current image. Tag arrays must
  contain strings only; malformed metadata is unknown and cannot select a version.
  `localVersionPresence()` preserves exists/missing/unknown; the boolean compatibility
  lookup throws on unknown, so update, rollback and download callers cannot mistake
  a failed read for permission to replace a tag. Rollback pulls only a confirmed
  missing version tag; an unknown lookup refuses before stopping the agent or restoring
  data. The new-build recreate prompt uses metadata versions only, never an exec-only version.
  Only a confirmed missing legacy image falls back to its original configured
  reference (possibly `:latest`);
  without either safe choice, resolution fails before removing the old container.
- **Cold backups** are `lib/cold-backup.ts`. The agent is stopped and a detached helper
  container, `rev4a-backup-<id>` from the agent's own image, archives its volume to
  `<REV4A_DATA>/backups` (bind-mounted at `/backup`) as `.partial`, reads it back and renames it,
  gives it to Rev4a's user (`OWNER=uid:gid`, mode 600); the agent is started
  again if it was running. Rev4a creates the helper before stopping the agent and starts
  it by Docker ID. Wait, cancel and startup recovery bind to that ID. A Docker read
  timeout leaves the backup state unknown and lifecycle requests blocked. The per-agent
  admission check sees the backup claim through launch, removal, partial cleanup and
  power recovery. The lifecycle owner also checks the helper name before volume changes
  and start, even after Docker confirms removal of the original helper ID.
  Update, Recreate and Restore retry unknown helper reads for up to two minutes.
  Once a rebuild has removed the old container, only a confirmed helper blocks recreation
  after those retries.
  Manual backups, Update, Recreate and Restore's safety backup allow 30 minutes for measuring the volume
  (`du` prints nothing until it ends), then 10 minutes between signs of progress, with
  a 6-hour ceiling. GNU tar checkpoints count during gzip archiving and read-back.
  On failure, Rev4a confirms helper removal before cleaning the partial and restarting
  the old agent. If it cannot confirm removal, the job reports how to recover.
  Helper labels distinguish the original running state from a live operation's request
  to leave the agent stopped. Private restart records at
  `<data>/backups/.rev4a-cold-restart-<agentId>` hold the helper ID, creation time and
  power recovery intent across helper removal. A timed-out stop keeps that intent pending
  until the agent stops or successful reads show it running for five consecutive minutes.
  An unstarted helper found beside a running agent is removed by ID without saving a restart
  record. Rev4a tries to quarantine unreadable or corrupt records and discards records
  older than seven days or belonging to a removed agent. If the record cannot be saved,
  the dashboard logs the error and keeps the intent in memory for cleanup and restart.
  Startup scans restart records independently and retries failed helper listings in the
  background with backoff capped at five minutes. Interrupted job recovery retries its
  initial Docker reads for up to two minutes. Legacy helpers with silent
  read-back use the 6-hour ceiling. Rev4a cancels and logs a legacy pre-operation helper
  if its agent has already restarted.
  Once Update or Recreate has removed the old container, two minutes of unanswered helper
  reads let the rebuild proceed. Abandoning it would leave the agent without a container.
  A same-name helper created outside Rev4a between the startup listing and its first inspect
  is finished by the next status read of the Backups panel.
- **Agent backups are plain files** (`lib/backups.ts`, `lib/backups-volume.ts`): `BACKUPS_DIR` is
  `<REV4A_DATA>/backups` (0700, created by `ensurePaths()` / `ensureHostDirs()`). Listing, size/mtime,
  existence, deletion and the pre-recreate pruning are `fs` calls on validated names (no request path, symlinks
  neither listed nor followed); a helper container is used only to write an archive, to restore one, and as the
  fallback to delete a file `fs` may not (root-owned, from an older helper). Older releases kept them in the
  Docker volume `rev4a-backups`; `lib/backups-migration.ts` (planner, resumable runner) and
  `lib/backups-migration-host.ts` (real dependencies) move them at startup, in the background, one verified
  file at a time (copy to `<name>.migrating`, `tar -tzf`, rename, chown/chmod, delete from the volume),
  and remove the volume when it is empty and unused. While it runs, listings merge the folder and the volume
  (the folder wins), and existence checks, restore and rollback read from wherever the file is.
  A file whose copy does not verify is skipped (kept in the volume, named in the status) and the larger ones
  still move; after "Docker did not answer" the migration retries every 5 minutes. `lib/backups-names.ts` is the
  one parser of a backup name (`agent-<id>-<kind>-<timestamp>.tar.gz`, anchored from the right) because agent ids
  may contain `-`: every selection of an agent's backups compares the parsed id, never a `agent-<id>-` prefix.
  The write helper first checks it can write to the mounted folder and says so when it cannot (SELinux,
  user-namespace remapping).
- **Host backups** skip the top-level `backups/` entry. `scripts/backup.sh` streams the contents of
  each top-level directory symlink under its own name. Both scripts check enumeration errors, and
  their archive listings reject any stored symbolic or hard-link entries. If tar reports a write-time
  error, `backup.sh` can keep a readable, link-free archive with a warning and exit status 1.
  `scripts/restore.sh` rejects links in incoming archives and checks for symlinks in the current
  tree before stopping the service. This also protects top-level directory links from the directory
  swap. Restore requires a complete, validated safety archive before replacing any current data.
- **Host backup and restore tests** run the shipped scripts against temporary data. Each host script
  invocation has a 30-second timeout and a separate process group. The test records output
  in a file and kills any remaining processes in that group before checking the result.
- **Agent updates** are `lib/agent-update.ts`, with their state in the `agent_upgrades`
  table (`lib/agent-update-state.ts`). An update counts the agent's transcript events per
  session and its complete cron identity/ownership inventory, takes a cold pre-update backup, recreates the container on
  the newer version (`lib/agent-recreate.ts`, argv only, env values outside the process
  table), waits for `/startupz` to report that version, re-applies Rev4a's config and
  checks the counts. A Gateway that is slow to start (past 10 minutes) is waited for up to 30
  minutes more before the update is called failed (`finishAfterRecreate` in
  `lib/agent-update-resolution.ts`). A `failed` or `interrupted` update is marked resolved
  (`resolved_at`, `resolution`; `status` untouched) only for an update that never produced a verification result (a slow start, or an interruption during `migrating` or `verifying` — never an interrupted rollback), and only with evidence checked now: running, ready,
  on `to_version`, baseline verification passing; at startup (not awaited) and on panel reads (at most
  every 5 minutes per agent). A rollback restores the pre-update backup on the previous version.
  Rollback reserves a unique name at claim and records `extracting` before creating the
  network-isolated Docker helper. It removes confirmed exited helpers and records `extracted`
  only after a successful exit and confirmed removal. If the archive vanished before the wipe,
  it restores the phase that applied before extraction. A retry removes leftover labelled helpers
  and checks potentially legacy attempts for an anonymous helper before extraction.
  A shared hold protects stopped agents during startup recovery, Start, Restart, Move and start,
  Recreate and Edit. Interrupted Update and Recreate recovery check it again under their final
  backup restart reservation, using a fresh container inspection and the latest update row.
  Once Docker confirms there are no rollback writers, `pending` allows the
  existing image to start, and `extracted` requires a match with the pre-update version.
  `extracting` stays held even after backup deletion. Only a legacy row with NULL phase and a
  missing backup falls back to the version check. Docker helpers in running, restarting or paused
  state block recovery. Startup, the hold check, Roll back and Restore attempt to remove inactive
  labelled helpers by ID, even if the archive has disappeared; a helper Docker still lists after that
  attempt (in any state) keeps blocking, since a created one could still be started. A container that
  reports Running and Restarting together (a crash loop) counts as stopped for the hold, and a backup
  Cancel rechecks the hold before restoring the previous power state. Manual Restore checks for labelled
  and legacy writers at admission and again before replacing data. Restore retires the cold-backup
  restart intent if a rollback writer or hold blocks recovery. The backup watcher also checks the
  hold before honoring a saved intent. A Restore that verifies Gateway readiness records a
  resolution on the latest held rollback row.
  Both run inside the Rev4a process; `markInterruptedUpdates()` at startup turns an
  unfinished one into `interrupted`. `lib/agent-busy.ts` gives the routes one 409 reason
  for "edit, update, recreate, restore or backup running". After a successful update, `pruneAgentImages()`
  keeps only images in use plus the newest and previous versions. After the row is `done`,
  `pruneBackups()` keeps the newest two `preupdate` archives for the agent across all source versions,
  then Rev4a invalidates the rollback archive availability cache. Failed and interrupted updates and
  Rollback do not trigger pruning.
  `lib/agent-update-cron.ts` holds the narrow, tested transition policy: only the upstream-owned
  `skill-collection-review:` retirement on 2026.9.3/2026.9.9 to 2026.10.10 is exempt. User jobs,
  changed owners, unrelated declared jobs and unreadable/partial inventories remain failures.
  Old cron-only failures have a separate background audit using their exact local pre-update
  archive (`lib/backup-cron-evidence.ts`). Original verification/failure fields remain intact;
  unknown ownership stays unresolved and rollback remains available. The same retirement-aware
  dispatcher handles startup and bounded panel retries, including an unavailable-at-startup Gateway.
  After successful verification of a 9.x -> 10.10 Update, `lib/agent-update-cron-account.ts` performs
  best-effort native `cron.update` account adoption only with exactly one connected ChatGPT OAuth
  profile. A model/profile selection captures ownership; restoring the original model (NULL for
  Default) retains ownership and inheritance. Counts/notes live in `cron_account_json`.
  Before the first native mutation, `cron_account_adoptions_by_update` commits the original model and
  temporary selection in Rev4a's DB, keyed by container, update ID and job ID so rollback followed
  by re-upgrade adopts again. Starting an Update atomically marks every unfinished earlier journal
  for that agent superseded (with a completion timestamp so older readers also skip it).
  Adoption runs under the Update's persisted lifecycle claim. Repair considers only the latest
  update's unfinished journal and acquires an exclusive lifecycle claim for that agent; a busy
  agent is skipped until a later retry. Update, rollback, edit, recreate and restore admission check
  that claim in their SQLite transaction. Repair also uses the shared cold-backup and
  in-process ownership checks. Restart clears repair claims without restarting their agents;
  only active update statuses enter interrupted-update container recovery.
  Every pass repairs an unfinished selection before counting
  an already-bound job as finished. Startup and a 60-second background retry repair recorded
  pins, including lost mutation responses, without adopting additional jobs. Fresh native revisions
  and re-read account/model metadata protect operator edits; no OpenClaw DB is written directly.
  Exact journaled pins are repaired even when the CLI-execution route did not create a binding.
  A job counts as associated only after its persisted inference binding to the intended account
  is verified after saving. Routes known before mutation to use CLI execution report
  **no binding needed (model left/restored)** without a binding. An absent binding on other
  routes leaves selection unverified and retries its journaled intent; a rejection stays failed,
  with no repaired count. Agents renders these persisted outcome notes.
  Zero/multiple profiles, existing bindings and native-runtime authority are not reassigned.
- **Agent recreates** are `lib/agent-recreate.ts`, with their state in the
  `agent_recreates` table (`lib/agent-recreate-state.ts`): the same-version counterpart
  of an update. A cold backup, then the container rebuilt on the image the agent already
  runs, then `/startupz`, then the runtime config. It answers `202` and runs in the
  background, so a page reload or a Rev4a restart does not lose it; at startup a job
  still active becomes `interrupted` and the agent is started again — after its backup
  helper has finished, never while the archive is written. After `done`, or after `failed` once failure
  handling finishes with a verified archive and confirmed backup cleanup, Rev4a prunes `prerecreate`
  archives to the newest two and protects a failed job's own archive. For either pruning hook, the latest
  update row's `backup_file` and retained Restore recovery references are protected regardless of age.
  Pruning skips while backups are being migrated or the reference lookups fail. This cleanup is
  best-effort, logs the removed names, and runs only from these job completion paths.
  The same `recreateAgentContainer()`
  serves the edit route (`PATCH` → 202, no backup), Update and Rollback.
  Before removing the old container, it reads that agent's `/root/.agent-token` with a
  5 s `docker cp` timeout and a 6 s deadline for the read. A valid token from the file aligns `OPENCLAW_GATEWAY_TOKEN` with
  the token the entrypoint uses. A missing, invalid or unreadable file keeps the copied
  value. Explicit `opts.env` overrides are applied last. The token is passed to Docker
  through the environment.
  When the first `docker run` fails (a Gateway that starts but never gets ready is not
  retried here), it is retried once, never on the outgoing container's image and never with a
  registry pull (`--pull=never`): on the image id the requested reference resolved to, read
  with the docker CLI before the port check (no tag is trusted or written, since a download or
  retention can move or remove one); when that id could not be read, on the caller's reference
  unchanged. When the recorded image is confirmed gone, the half-created container is removed,
  nothing is started and the operation fails, naming the requested image.
  Rebuilt port publications retain each specific `HostIp` from the inspect:
  IPv4 addresses stay explicit, IPv6 addresses use Docker's bracket syntax
  (`[::1]:3701:3001`), and UDP suffixes are preserved. Empty, `0.0.0.0` and `::`
  bindings retain the plain `hostPort:containerPort` form; duplicate wildcard
  families produce one `-p`. Explicit `portArgs` still replace all carried bindings.
  Host-port conflict parsing understands address prefixes before any removal.
  Only the claimed Edit (including removal of a memory limit) and Recreate jobs opt
  into `lib/agent-stop.ts`: verify the original container ID and its `AGENT_ID` label,
  then stop and remove that immutable ID. A missing/mismatched ID refuses the operation.
  The 60 s stop allowance covers normal SIGTERM cleanup without waiting for OpenClaw's
  extended 325 s drain. The stop CLI has a 65 s deadline, each inspection 5 s (both
  inactivity and wall-clock, aborting the HTTP request at the deadline), and removal 15 s: at most 90 s before the rebuild, within
  the background job's budget. Stop failure/timeout, exit 137, or an unconfirmed stop
  emits a lease warning before `rm -f` of that same ID. Edit/Recreate job messages retain
  the warning on success and failure. When Recreate's cold backup has already stopped
  the agent, that existing 30 s stop is its graceful stop; no second stop is issued.
  Recreate observes the backup's exit status/kill fallback and persists a lease warning
  before archiving, including when the backup itself later fails. Only this caller opts
  into observing the backup stop. Cold backup, Rollback and lifecycle Stop use
  `stopAgentContainer()` in `lib/agent-power.ts`. It gives `docker stop -t 30` 45 s before
  trying `docker kill` with a 15 s soft timeout. Docker's "is not running" reply or a
  socket inspection that confirms the container is stopped and outside a restart satisfies the stop (BUG-80).
  Tracked power commands and inspections use the immutable container ID. Each power CLI
  keeps an in-process lifecycle claim beyond its soft timeout. The lifecycle routes give
  their own timed-out command another 15 s to report its result. Cold-backup recovery
  waits up to 60 s for a pending command and keeps the restart record for the watcher
  if Docker still has work in progress. Background starts and replacement `docker run`
  calls wait up to the 20-minute claim limit.
  After the 10-minute hard limit sends SIGKILL to the CLI, observation starts without
  waiting for the CLI's close event. The claim remains until 60 s of stable power
  observations or another 10 minutes elapse (BUG-76).
  No lease file is deleted: an existing stale lease must expire, because clearing an
  unproven owner could permit concurrent volume writers.
  `agentBusyReason()` (`lib/agent-busy.ts`) covers it for every route that changes an agent.
- **Where Rev4a listens (SEC-9B, 1.28.0).** `REV4A_LISTEN` (panel) and `REV4A_AGENT_PORTS_LISTEN` (agents) are resolved by
  the pure `lib/listen-addresses.js` (`listenAddresses()`, `agentPortsListen()`). The panel defaults to `all`
  (one `server.listen(PORT)`); agent ports default to keeping each current binding, with new agents on `0.0.0.0`.
  Explicit `all` moves every agent binding back to every interface on its next rebuild. `local` / `<IP>`: `server.js` builds one `http.Server` per
  address, all with the same request and `upgrade` handlers, so the terminal WebSocket works on each; the addresses are
  127.0.0.1, ::1 (when the host has it), the requested IP, and on Linux the Docker default-bridge gateway (`GET /networks/bridge`
  → `IPAM.Config[0].Gateway`, what `host.docker.internal:host-gateway` resolves to) because agents reach the model at
  `host.docker.internal:3740`. Docker Desktop reaches the host's loopback, so no gateway there. The lookup retries the Docker
  API three times, then reads docker0 with `ip -4 addr show dev docker0` (Node lists only interfaces that are up, and docker0
  is down while no container uses the default bridge). Still not found: loopback only, one warning, and a background retry
  every 30 s that adds the bridge listener as soon as it is found, without a restart (seen live 2026-11-18: one start under
  load missed it and agents lost their model until the next restart). An address the host lacks, or an invalid value, falls back to `local`; loopback v4 is always bound.
  Explicit wildcard IP spellings (including expanded and IPv4-mapped IPv6) are invalid; a wildcard gateway is never added.
  The effective result is published in `REV4A_LISTEN_STATE` for `GET /api/system/listen`; agent mode `keep`
  distinguishes an unset setting from explicit `all` on the System Remote access section. The terminal server stays on
  127.0.0.1:3741. Agent ports: `portMappingArgs(start, end, hostIp)` adds `<ip>:` (IPv6 in brackets) to `-p`; create, the range
  edit and recreate read the setting through `agentPortsHostIp()` (`.env` first, so a Config change counts at the next
  Recreate; a copy the launcher took from `.env` is ignored via `REV4A_DOTENV_KEYS`, so clearing the entry applies at once). An IP the host lacks reads as `local`; recreate refuses, before removing the old container, any `-p` on a missing address. On recreate a set value overrides each binding's old HostIp; unset keeps it (SEC-22 LC-01). Port edits use
  `portArgsFromBindings` with the new range and the existing Control UI (3000/tcp) HostIps, including dynamic
  publishes with no fixed old HostPort; an explicit setting overrides them, while unset keeps those addresses. `REV4A_LISTEN_STATE` and `REV4A_DOTENV_KEYS` are runtime-only keys.
- **Host ports** have one source of truth: `lib/agent-ports.ts` holds the pure rules
  (`validatePortInput`, `findAvailablePortBlock`, `portMappingArgs`,
  `hostPortsFromBindings`, `hostPortsFromArgs`) and `lib/agent-ports-server.ts` answers
  which ports are taken (`getHostPortHolders()`, `getUsedHostPorts()`; server-only, it
  talks to the Docker socket). Creation, the create form, the edit flow and every
  container rebuild (update, recreate, rollback) read their numbers from there. One block
  maps to the container's gateway port 3000 (`3700-3709` → `3700-3709:3000-3009`); all
  flows produce the same validation messages, and a flow rebuilding a container excludes
  that container's own ports, so its block never conflicts with itself.
  **A stopped container still holds its block**, but neither `docker ps -a --format
  '{{.Ports}}'` nor the Docker API's container list reports its ports (verified on Docker
  29: both return nothing). The lookup therefore reads each container's
  `HostConfig.PortBindings` — the only source covering the stopped ones. Without that, a
  new agent could be handed the block of a stopped agent, and the clash only surfaced
  later, when that agent was started again (`Bind for 0.0.0.0:3730 failed: port is
  already allocated`), after the container it was replacing had been removed.
  `recreateAgentContainer()` refuses such a clash **before** removing anything, naming the
  container that holds each port, so the agent stays up and the operator changes the range
  from the Edit panel; a failed `docker run` no longer leaves a container behind.
  The two forms validate a range **as it is typed** against that same set — the create
  wizard through its page prop plus `GET /api/agents/ports`, the Edit panel through the
  endpoint when it opens — so both show the same message and disable their action while
  the range is refused, instead of letting the server refuse it on submit.
- **Memory limit** (`lib/agent-memory-limit.js`, pure helpers shared with the daemon; `lib/agent-memory-limit-server.ts`): optional and never defaulted. `recreateAgentContainer()` carries `HostConfig.Memory` and `MemorySwap` from the inspect into `docker run` (`--memory`, `--memory-swap`), so no rebuild loses a limit; `opts.memoryLimitMb` overrides it (a number sets it with swap equal, `null` rebuilds without any flag). Setting a limit is `docker update --memory <b> --memory-swap <b>` (live); removal goes through an agent edit with `removeMemoryLimit`, because `docker update` cannot lift a limit. The global default for new agents lives in `agent-defaults.json` (`lib/agent-defaults.ts`).
  Create/Update admission uses shared pure version-specific resource policy plus bounded Docker API
  facts (`lib/agent-resource-policy.js`, `lib/agent-resource-preflight.ts`). Exact 2026.10.10 and 2026.12.3 refuse
  a finite limit below 4096 MiB; 9.3/9.9 retain the operator's cap choice. Unlimited remains unlimited.
  Host planning counts running agent caps, unlimited usage plus headroom, other container usage and
  in-flight reservations. Unknown/insufficient facts refuse before mutation. Process-local claims
  prevent concurrent requests spending the same capacity and are released on all exits. This is a
  measured candidate policy, not a universal memory guarantee or a new global default.

- **CPU limit** (`lib/agent-cpu-limit.js`, `lib/agent-cpu-limit-server.ts`): optional decimal cores stored by Docker as `HostConfig.NanoCpus`. Create and the shared recreate builder emit `--cpus` for a NanoCpus cap. The recreate builder also carries `CpuQuota` and `CpuPeriod` when NanoCpus is absent, plus `CpusetCpus` and `CpuShares`. Before removing a container, it checks Docker's current core count. `dockerCoreCount()` (`lib/agent-images.ts`) asks the docker CLI and keeps the answer for 30 seconds; a rebuild always asks again. Create, the live limit and the saved default validate against it and answer `503` when Docker does not say. Reads show an unknown count as `null` after 3 seconds. Nothing falls back to the computer's own count. It reduces oversized bandwidth caps and drops affinity lists that name unavailable CPU indices, warning about each change. Its retry reuses the normalized arguments. Restore and startup recovery start the existing container with its HostConfig. Live settings use `docker update --cpus` or update the quota on containers configured with CFS flags. Live CPU and memory writes are excluded during lifecycle preflight, before a rebuild can capture the settings. Removing either cap starts an edit job that checks whether recovery left the container stopped for review before rebuilding it. The defaults in `agent-defaults.json` only prefill Create.
- **Agent edits** are `lib/agent-edit.ts`, with their state in the `agent_edits` table
  (`lib/agent-edit-state.ts`). Changing the display name (`AGENT_NAME`), changing the port
  range, removing the memory limit or applying a CPU change that requires a recreate rebuilds the container on its current image build.
  `resolveEditImage()` (`lib/agent-images.ts`) matches the container's image ID in the local
  listing and names that exact build with a reference that never moves: its revision tag; a
  build of known version without one gets its identity revision tag (`docker tag`, as the
  untagged-image repair does) while Docker answers normally, else the image ID. The plain
  version tag is never used, because a download can move it between selection and
  `docker run`. An image the
  listing does not show is looked up by ID: kept by ID when it exists, the Recreate resolver only
  when Docker confirms it is gone, and the Edit is refused before anything is removed when Docker
  cannot tell. A newer downloaded build therefore reaches an agent only through Update or
  Recreate, which take a cold backup first. A stopped agent stays stopped (`docker create` instead of
  `docker run`, `was_running` in the row for the startup recovery). Edit keeps the data volume
  and skips the cold backup. Like Restore, it returns 202 and runs in the background. The parameters
  live in the row, so recovery can tell what was being applied. The panel shows a banner
  and the agent card an `EDITING` chip.
- **Agent rollbacks** (`runRollback` in `lib/agent-update.ts`) replace the volume before the container, so
  `prepareAgentRebuild()` (`lib/agent-recreate.ts`) runs every check that can refuse the rebuild before the stop.
  Its plan goes to `recreateAgentContainer()`, which asks again only for ports and addresses.
  Before that, `assertRollbackArchiveReadable()` lists the whole archive with the same `tar` that extracts it, in a
  read-only helper without the agent's volume, so a damaged backup never costs the current data. It runs before
  the stop to add no downtime (the Docker command has the extraction's one-hour limit), and uses `tar t` because
  `gzip -t` accepts a tar cut short inside a valid gzip stream. The helper carries `rev4a.archive-check.agent=<id>`;
  at startup Rev4a removes, best effort, the ones a previous process left behind (never one this process is running).
  A delete from the panel is kept away from the archive a rollback reads: `deleteBackupFile()` refuses
  (`BackupInUseError`) the archive of a rollback in `rolling_back` (file names compared without case), and a rollback
  does not start while a delete of its archive is in progress in this process (a counted mark). Each check runs in
  the same tick as the claim or mark it guards. For the agent's latest rollback archive the delete route also asks
  Docker, read-only (`rollbackReaderReason()`, which never removes a helper), for a rollback helper that outlived its
  rollback (attach timeout, restart) and answers `409` while one that is not exited is listed or Docker cannot tell. Not covered: a delete helper container that outlives a CLI timeout, and the legacy
  volume migration removing a source under a helper that outlived its rollback (both pre-existing and rare).
- **Agent restores** are `lib/agent-restore.ts`, with additive preflight/phase/recovery fields in
  `agent_restores`. The 202 response claims the job; expensive checks run in the background before
  stopping the agent. The source is copied to a private directory on the backups filesystem and
  inspected there; extraction uses only those pinned bytes. `lib/backup-inspection.ts` validates
  the gzip/tar stream, canonical config and core SQLite/WAL evidence. Native SQLite integrity work
  runs in a deadline-limited subprocess (`lib/backup-sqlite-worker.js`). Its native dependency
  is resolved through Node from the package working directory set by `rev4a serve`, so a
  bundled module identifier cannot leak into the subprocess. The pure
  `lib/backup-compatibility.ts` shares verified schema ceilings with the cron source reader.
  A cold recovery backup must succeed before replacing the volume; referenced recovery files are
  protected from automatic pruning while their restore history remains. Completion requires actual
  Gateway `/startupz` readiness. Partial failures retain recovery information and stop the agent.
  Startup records active restores as interrupted, except interrupted extraction becomes unresolved
  with its persisted helper name and keeps the volume reserved. It makes no Docker discovery or
  cleanup calls and never revisits historical rows. The operator can confirm Resolve restore in
  Agents > Backups: only that restore's labelled helpers are removed and confirmed absent before
  releasing the reservation. Cold-backup helpers and the agent container are left untouched. Old `done` rows without readiness evidence are labelled as unverified in
  the panel, without inventing a historical failure. Legacy-volume backups wait for migration into
  the host directory; metadata-free archives can use recognized core schemas. A versioned archive
  is checked against the target's core schema ceilings. Unknown targets, unrecognized metadata-free
  schemas, corruption and newer formats refuse before mutation. Core checks do not certify private
  plugin downgrade compatibility.
- **The four job tables share one implementation**: `lib/agent-job-state.ts` builds the
  insert/update/latest/active/`markInterrupted` machinery for `agent_upgrades`,
  `agent_recreates`, `agent_restores` and `agent_edits`; each `lib/agent-*-state.ts` keeps
  only its table's types and function names. They were four near-identical copies that had
  started to drift. At startup `lib/agent-jobs-maintenance.ts` prunes each table to the
  newest 20 rows per agent — the panel reads the latest row only, so the rest is history.

Lifecycle insertion rechecks the latest job of every lifecycle kind and inserts its claim in one
short immediate SQLite transaction (`lib/agent-job-state.ts`). This closes cross-operation races after
asynchronous preflight. Rollback reactivation claims the exact ended, still-latest update row in the
same kind of transaction after its backup/container checks; a changed status, newer update or active
Restore/Edit/Recreate refuses with 409 before scheduling the rollback worker.
Unresolved restore rows keep their existing cross-lifecycle reservation during manual resolution.
A synchronous per-agent action guard prevents duplicate resolves; a failed Docker request keeps
the unresolved row for an explicit retry. There is no startup or periodic restore cleanup scan.
`agentBusyReason` also refreshes synchronous state after its cold-backup
probe. A conflict is an explicit refusal before either job can mutate the agent.

- **Startup repair of the token file mode.** `instrumentation.ts` runs `repairAllTokenFileModes`
  (`lib/agent-token.ts`, not awaited, logged) on every running agent: a `/root/.agent-token`
  that an older release left 0644 becomes 0600 (a constant script that only removes group/other
  permissions, so a stricter mode stays; a missing file or a symlink is left alone; idempotent). Stopped agents are fixed at a later Rev4a start.
- **Browser access** to an agent's Control UI goes through `lib/agent-devices.ts`:
  `openclaw devices list | approve | reject | rename | remove` and
  `openclaw dashboard --json`, run inside the container with the async `dockerExec`.
  The gateway token is resolved inside the container (`/root/.agent-token`, then its
  environment), never passed in argv. Every supported OpenClaw answers `/startupz` with
  JSON and always requires approval; when that read fails the panel says it could not
  tell, instead of guessing.
  `buildInviteLink()` builds the plain token link for someone else; the invite route
   refuses agents without approval. Every link's token is read inside the container,
   and its host is the request's `Host` header (`hostnameFromHostHeader()`), never a
   caller-supplied value.
- **Telegram DM pairing** lives in `lib/channelManager.ts` and the operation-specific
  `lib/channel-pairing-store.js`. The channels routes find the running agent through the
  Docker Engine API and read its config asynchronously. Each pairing request starts the
  pending CLI read and the approved store read in parallel with separate 20-second
  command deadlines. Config contains the bot binding; approved senders use OpenClaw's
  native store. Reads prefer the public async `openclaw/plugin-sdk/channel-pairing` export resolved
  from the installed global package, with a legacy sync fallback for older builds. Removal remains
  an isolated private native capability; a read does not require removal support. Clear preflights
  both operations, validates all entries and confirms the final empty list before a bot change or
  disconnect can write config. Pending malformed/unreadable JSON produces an explicit error while
  retaining readable approved results. No new pairing schema or fleet probe is introduced.


**Agent summary read cache** (`lib/agent-read-cache.ts`):

- The dashboard's Next.js routes share a process-local store on
  `globalThis.__rev4aReadCache`. The fleet summaries find their agents in the shared
  Docker lists below. Crons and System Health revalidate through the same discovery
  helper on every request so they can report a Docker outage immediately.
  Discovery errors expire immediately, and mutation and validation callers
  discover containers live. Model config and Telegram summaries use a 30-second
  freshness TTL. The Browser access summary uses 120 seconds. On the visible
  Agents list, allow about 2.5 minutes for an outside pairing change to show:
  the TTL, the 15-second poll, and the roughly 8-second `openclaw devices list`
  refresh, whose result is picked up on a subsequent poll. The per-agent Browser
  access panel continues to read live and shares successful results with the
  summary. Crons and System Health share a 60-second freshness TTL. Each
  per-agent key contains the Docker name and full container ID.
- Concurrent cold reads await one loader. Once the TTL elapses, a request can
  use the previous value while one background refresh runs, up to ten times
  the TTL. A failed refresh keeps a usable value and delays retries by 10 seconds.
  A cold per-agent failure uses a 10-second error TTL. Process-wide queues enforce
  per-read concurrency limits. At most 1,024 agent summary keys can have active
  or queued loaders, and at most 1,024 completed entries are retained. A queued loader
  uses a fresh result published while it waited. The newest-started successful
  read wins when live and summary reads overlap. The panel still returns its
  live result if the cache cannot track a new key at capacity.
- Invalidation drops the value and prevents reads started before it from storing
  their results. Post-invalidation callers share a single follow-up after the old
  loader settles. Start, stop, restart and delete clear discovery and every
  cached container ID for the affected name. System Health keeps a separate,
  bounded history of the last cron results and can answer from that history
  while a new read is pending, including after invalidation. A dashboard restart
  clears all cache state.

**Shared Docker lists** (`lib/docker-snapshot.ts`):

- Docker can take seconds to list containers and images on a busy host. The routes
  that only display them share one copy in the store above, so one refresh of the Agents
  page normally costs one container list and at most one image list (a second container list
  only when the agents take more than 3 seconds to inspect): `GET /api/agents`,
  `/api/containers`, and the gateway, models, channels, devices, activity and
  image-status reads.
- Containers are reused for 3 seconds, images for 30. An expired copy is never served
  while it refreshes. A failure is never stored and never becomes an empty list: each
  route decides what it can show without it (`GET /api/agents` works without the image
  list, not without the containers). A list has a 30-second deadline.
- `runDocker` forgets the containers when a command that changes them ends (`run`,
  `start`, `stop`, `rm`, …) and the images after `pull`, `tag`, `rmi` and the like, also when
  the command failed or timed out. Start, stop, restart and delete also forget the containers
  through `invalidateAgentReads`. A change made outside Rev4a, or by a detached backup
  helper, shows when the copy expires.
- **Only display reads may use it.** Anything that decides or changes something keeps
  asking Docker: create, ports, image choice and pruning (`listLocalAgentImages`), power,
  limits, recreate, edit, update, restore, delete, volumes, backups and Caddy. Crons and System
  Health verify Docker on every poll. Per-container inspects are never shared. The session
  daemon is another process and has no copy.

**Running commands inside containers** (`lib/docker-exec.ts`):

This module is how a route reaches an agent container. The migration to it is
not finished — routes predating it still shell out directly — so treat these as
the rules for anything you touch, not as a description of the whole tree:

- **Stdin commands have bounded output.** `dockerExecWithInput` counts the combined
  stdout and stderr bytes against `maxBuffer` (default 1 MiB). Exactly the limit
  is accepted; the next byte stops retention, clears the deadline timer, kills
  the Docker CLI child, and rejects once with
  `docker exec output exceeded <n> bytes`. Late output/close/error events cannot
  change the outcome or trigger the missing-wrapper fallback.
- **Short host reads** (`docker ps`, `docker inspect`, raw bytes of a container file) can use `lib/docker-cli.ts`:
  argv, asynchronous, and a read cut off by its deadline is always a failure.
- **Never `execSync`/`execFileSync` in a request path** (`scripts/test-async-host-commands.mjs` checks `app/`). They block Node's single
  thread: while one runs, no other request is served and no agent's stream
  advances. A `docker exec` costs ~90 ms warm and the OpenClaw CLI costs
  seconds, so a route that walks the fleet freezes the event loop for the sum of
  all of them. Use `dockerExec` / `dockerExecShell` and their `…NoFail` variants.
- **`mapWithConcurrency` is fail-fast, like `Promise.all`.** If the mapped
  function rejects for one item, the whole call rejects and results already
  computed for other containers are discarded. Fanning out over a fleet requires
  the `…NoFail` variants, or an explicit per-item try/catch, so one unreachable
  container cannot blank an entire page. Callers: `app/api/skills/route.js`,
  `app/api/credentials/detect/route.ts`,
  `lib/credentials/delivery.ts`, `app/api/workspace/route.ts` (every read, listing and
  save, including the write script fed on stdin).
- **Never interpolate a secret into a command string.** Pass it through the `env`
  option and reference it as `"$KEY"`; command substitution inside an
  interpolated value would otherwise execute on the host. Only the *name* reaches
  argv, as `docker exec -e KEY` — docker forwards the value from its own
  environment, so it appears neither in the host process table nor in any
  rejection built from that argv.
- **Deadlines are enforced inside the container.** Node's `timeout` kills only the
  `docker` CLI client; the process in the container has no TTY and keeps running,
  which piled up dozens of `openclaw devices list` (~200 MB each) on slow agents.
  So `dockerExec`, `dockerExecShell`, their `…NoFail` variants and
  `dockerExecWithInput` run every command as `timeout -k 5 <N> <argv…>`
  (N = the timeout in seconds, rounded up; `-k` rather than `--kill-after=`
  because busybox accepts only the short form; built as an argv array, never a
  shell string), and the host-side timer is only a safety net a few seconds longer.
  `timeout`'s exit 124 reads as "timed out"; exit 137 as "timed out or was killed
  (exit 137)", because an out-of-memory kill of the command looks the same. The
  `…NoFail` variants return '' on a deadline, except for a caller that sets
  `partialOnTimeout` (the credentials probe, whose sentinel proves completeness).
  An image where the wrapper is unusable — no `timeout` (exit 125/126/127 and
  "executable file not found"; Docker Desktop 29 prints that on **stdout**, so
  stdout and stderr are both checked) or a busybox that rejects `-k` (exit 1,
  `timeout: unrecognized option`) — fails once, is retried without the wrapper and
  remembered per container in memory (`unwrappedContainers()`). The wrapped command's own
  output is never proof of that: it can hold any text (a file named `Usage: timeout`), so a
  suspected miss is confirmed by one probe in the same container, run without the wrapper
  (`timeout -k 1 5 true`); only if the probe fails the same way is the container
  remembered, otherwise the original error is thrown. Cron history, toggles, and removals
  in `lib/openclaw-cron.ts` use the async helper. History requests for the same
  container, job, and limit share one pending read. Toggles and removals for the same
  container and job run in order. When every Gateway port fails, one `[cron]` warning
  names the operation and a fixed failure category per port (`timed out`, `exit N`,
  `invalid answer`, `Docker unavailable`, `failed`), never the CLI output. The daemon's two container reads (`containerExec`
  in `daemon.js`: the costs gateway calls and the packages status)
  use the same wrapper; the argv builder, exit-code mapping and fallback decision are
  one CommonJS module, `lib/exec-timeout.js` (with its `.d.ts`).
  Skill reads, `test -d` and `rm -rf` of a workspace skill (`app/api/skills/save` GET and
  `delete`) and the model route's config reads (`app/api/gateway/agent`) use it too, with
  `rejectOnHostTimeout`.
  **Not yet covered** (card BUG-7): the reads of `app/api/skills/promote` (host-side deadline
  only, through `lib/docker-cli.ts`), the atomic write and `docker cp` of
  `app/api/gateway/sync.ts` (its reads and `config patch` already use the wrapper), `app/api/agents/` (`config-json`, `token`,
  `create`), the Telegram atomic config write in `lib/container-file-write.ts`,
  `lib/subscription-login.ts` (bounded by its own
  `timeout 900`) and `terminal-ws-server.js`.
- **A host-side kill resolves by default.** `docker exec` exits 0 on the SIGTERM Node sends
  when the deadline passes, so a command killed halfway *resolves* with whatever
  it had already printed (this is what remains for a `docker` client killed by the safety-net timer). A `try/catch` therefore cannot tell a truncated read
  from a complete one. Where that distinction matters, make the script prove it
  finished. In `detect.ts`, a `probe:complete` sentinel before the slow calls
  proves the local reads completed. Anything that writes back what it read must refuse to write when the
  proof is missing. Cron history, toggles, and removals, the Channels config read and the
  provider sync's version and config reads set `rejectOnHostTimeout` to treat that host
  deadline as a failure (the cron calls then try the next Gateway port).
- **A rejection carries `stderr`, never the command.** Node's own message is
  `Command failed: <argv…>`, which reproduces whatever was interpolated into the
  script. `dockerExec` replaces it with `docker exec <container>: <cause> —
  <stderr>`. Callers whose messages travel hide that stderr before they store or
  return it: credential delivery (`execFor` in `lib/credentials/delivery.ts`) and the
  Gateway sync go through `lib/command-error.ts` (SEC-37), so `SyncResult.error` and
  `last_error` keep only the cause and a fixed classification.

`dockerExecWithInput` uses `spawn` rather than `execFile` because
`promisify(exec)` silently ignores an `input` option: the process starts, stdin
is never written, and the command hangs with no error to point at.

- **Environment file permissions.** Config saves (and System access presets), initial password setup
  and `writeEnvVar()` replace `.env` atomically through `lib/env-write.js`: a `0600` temporary file in
  the same folder (never readable by group or others, whatever the umask or the old mode, on a filesystem
  that honours file modes; a mount that sets its own modes decides for itself), fsync,
  rename over the file, then a best-effort folder fsync. A full disk, a crash or any other failure
  leaves the previous file byte for byte; a crash can leave a `0600` `.env.tmp-*` file with the same secrets behind (nothing removes it; delete it by hand).
  The previous owner is kept (when `chown` fails, root gives up the save and another user continues);
  a symlinked `.env` stays a link and its target is replaced; a dangling link, a link loop or a target
  that is not a regular file is refused. The folder must be writable, with no in-place fallback, and
  hard links to `.env` are detached. The launcher's first-run file is new and its startup repair
  already uses a temporary file and a rename.
  `ensureEnv()` also tightens an existing file with broader permissions before
  any content repair or child startup, logging the permission repair once.
  It does not rewrite content just to repair permissions.

- **Operator restarts (1.29.0, NET-1a).** Config, Setup and System share the server-only
  `lib/rev4a-restart.ts` planner. `INVOCATION_ID` plus this process's
  `/proc/self/cgroup` membership in `system.slice/rev4a.service` selects systemd (user.slice units are excluded); an unrelated active
  unit never qualifies. Otherwise the runtime-only `REV4A_SUPERVISED=1` set in the
  launcher's child environment selects the supervisor. Config hides/ignores this key;
  startup's existing idempotent runtime-key repair removes stale persisted copies.
  The routes send `{ status: 'ok', restarting: true, mode: 'systemd' | 'supervisor' }`
  then use Next's `after()` to daemon-reload and restart the unit (direct systemctl as root, sudo -n otherwise), or
  write `<REV4A_DATA>/data/.restart-flag`. The supervisor reloads all three services and
  re-reads `.env`. Neither route SIGTERMs itself. With neither owner, 409 says
  **Restart Rev4a by hand to apply** and changes nothing. A supervisor directory that
  is not writable fails before scheduling; post-response failures are logged. A refused
  systemd restart falls back to the flag when supervised.
  Presets share the Config validation/write path in `lib/env-edit.ts`; they add no
  dependency, schema migration, startup scan or automatic network change. Non-secret startup
  access settings come from process.env (never mutated by saves), so proxy-only edits remain
  pending across UI reloads.

- **The process model and self-update.** `rev4a serve` (the systemd unit's process) is a
  launcher that supervises `rev4a _run <port>`. Preflight runs in `_run` on each launch,
  including after an update, before starting Next, the daemon and the terminal WebSocket.
  It waits for the Docker daemon when the Docker CLI is on PATH. Otherwise it checks
  common Docker binary and socket paths and looks for Podman on PATH. Auto-install runs
  only as root on Linux when `ID` or `ID_LIKE` in `/etc/os-release` identifies Debian,
  Ubuntu, or a derivative and those runtime checks find nothing. The process environment
  can disable it with `REV4A_DOCKER_AUTO_INSTALL=0`.
  Eligible launches use a host-wide lock at `/run/rev4a-docker-install.lock` and
  `flock` from util-linux to serialize stale lock recovery. The holder rechecks for runtimes
  before apt and before the Docker install script. A leftover lock older than 15 minutes
  is logged and replaced.
  `rev4a update` installs the new version, then `rev4a restart` writes
  `.restart-flag` in the data directory; `_run` sees it, stops its children, waits for the
  port to come free and exits with code **42**, and the supervisor relaunches `_run` on the
  new code — so the supervisor itself never goes down (the unit's `NRestarts` stays 0).
  `_run` atomically writes private `run.pid` and `server.pid` records in the data directory
  for itself and `server.js`. Each holds the PID, port, OS start time and package root.
  The supervisor bind-probes the port before preflight. On a conflict it only signals
  recorded processes for that port whose OS start times still match. It sends SIGTERM,
  rechecks identity before escalating to SIGKILL after five seconds, and polls for the
  port to become free for up to another five seconds. `ss` on Linux and `lsof` on macOS
  are optional diagnostics for a port that remains busy. An orphan from an older release
  without a PID record is treated as another program. The `restart` fallback only signals
  the recorded dashboard server, leaving `_run` available to process the flag.
  The dashboard's **Update now** is only a detached `rev4a update` (`POST
  /api/update-check`): it must not try to restart anything itself, because the update
  stops the very process that spawned it, and the CLI's own flag is the mechanism that
  matters. Its output goes to `update.log` in the data directory, since nothing else can
  report the outcome: the banner records what it asked for, waits for the running
  version to change and only then reloads (see `VersionBanner`).
- **npm release availability.** After `npm view` reports a different version, the
  update-check route uses `lib/npm-release.js` to fetch the npm version manifest and
  send a `HEAD` request to its tarball URL. A missing tarball suppresses the banner for
  a 60-second cache period. In the npm install path, `rev4a update` uses the same check
  up to 13 times, with 30 seconds between checks while the tarball is missing. The wait
  uses the `installing` phase. If the tarball stays missing, the CLI records `failed`
  and exits before npm install, build or restart. An inconclusive check leaves npm to
  decide, and git checkouts continue through the pull and build path.
- **Update state and screen.** `lib/update-state.js` (CommonJS, shared by the CLI and the
  server) keeps `update-state.json` next to `update.log` in the data directory:
  `{ phase, from, to, startedAt, updatedAt, pid, claim?, error? }`, written atomically.
  Phases: `starting` → `installing` → `building` → `restarting` → `done`, or `failed` at
  any point. It is a hint for the UI, never a lock on the install itself. Read rules: older
  than 30 minutes, or more than 5 minutes in the future, is no update; a dead updater pid in
  a running phase reads as `failed` (`restarting` is exempt: the updater exits on purpose);
  `restarting` becomes `done` when a server that started after the write answers *and runs
  the target version* — another version is `failed` ("Rev4a restarted on X, not Y"), and a
  restart nobody picked up within 5 minutes is `failed` too, so the guard lets go.
  The running version is what `server.js` read from `package.json` once at process start
  (`REV4A_RUNNING_VERSION`, `REV4A_STARTED_AT`); the file on disk is not used, because npm
  replaces it before the build and the restart while the old server still answers.
  **Guard:** one update at a time. `POST /api/update-check` and `rev4a update` both go
  through `claimUpdate`, which checks and writes `starting` synchronously with a unique
  claim token before anything is spawned; the route hands its claim to the child in
  `REV4A_UPDATE_CLAIM` and the child's pid replaces the route's only while the state still
  carries that claim. `proxy.ts` answers 503 to mutating API calls while an update is in
  progress (exempt: auth, update-check, update-status, the agents' provider proxy).
  `GET /api/update-status` reports the state, the running version and a redacted log tail;
  `UpdatingScreen` (every tab) and `VersionBanner` judge "the new version answers" from that
  running version through one shared function.

### Browser sessions and password changes (SEC-21)

Login signs the admin JWT with a `pwf` claim from `lib/session-fingerprint.js`
(CommonJS with a sibling `.d.ts`, shared with `server.js`). It is HMAC-SHA256,
keyed by the JWT secret, over `rev4a:session-password:v1\0` followed by the password,
base64url encoded and truncated to 22 characters. The JWT never contains the password.
The helper compares fingerprint strings through fixed-size SHA-256 digests using
`timingSafeEqual`; missing and non-string claims fail closed.

After `jwtVerify`, API authentication (`requireAuthJWT`), the cookie-only session check
(`/api/auth/check`), protected pages (`proxy.ts`) and terminal upgrades (`authorised`
in `server.js`) require the claim for the current effective password. The APIs and
pages use `getPassword()`; the CommonJS server uses
the same environment-first, `.env`-fallback rule, with the same trimming of file
values and data directory. An empty password cannot authenticate a cookie session.
A Config password change applies after restart; until then the inherited environment
still holds the effective password. `Authorization: Bearer <REV4A_TOKEN>` remains an
independent API path. HS256 and the 7-day lifetime are unchanged. Cookie flags follow the scheme the
browser shows in `Origin` (`lib/session-cookie.ts`): Secure + Strict on HTTPS or when unknown, non-Secure
Lax on plain HTTP; `POST /api/auth/refresh-cookie` upgrades an HTTP-made session once on HTTPS.

**Upgrade:** every browser logs in once after updating; older cookies lack `pwf`.
This stateless check automatically refuses the previously issued cookies without a
session table or repair job. No database, `.env`, provider key file or agent volume
is written or migrated. First startup adds no scans or background work, and older
OpenClaw agents are unaffected. Rollback can read all existing data and accepts
the additional JWT claim, but restores the older release's session validation and
loses password-change revocation. `scripts/test-session-fingerprint.mjs` tests real
login tokens against all four verification sites with isolated environment/files
and a VM extract of terminal authentication, without starting `server.js` or using Docker.

### Browser API write boundary (SEC-18)

`proxy.ts` applies the existing update guard first, then a shared origin guard to
POST/PUT/PATCH/DELETE under `/api` (including `/api` itself). The origin guard applies
only when `rev4a_token` is present and `Authorization` is absent; it does not verify the
cookie or Bearer token, which remains each route's responsibility. A request whose browser
sends `Sec-Fetch-Site: same-origin` (and an Origin other than `null`) passes first: the browser
computes it from the real page and target URLs, so it stays right behind a reverse proxy that
rewrites `Host` (nginx's default), and another site cannot forge it. Otherwise, with `Origin`, a
case-insensitive host:port match against `Host` is required. Both authorities are parsed
using the Origin's scheme: explicit and implicit HTTP :80 / HTTPS :443 are equivalent,
while other ports remain significant. For browsers that send no
fetch metadata behind a reverse proxy that rewrites `Host`, an operator can explicitly trust the dashboard's public origin through `REV4A_ALLOWED_ORIGINS`,
a comma-separated list of full HTTP(S) origins; its comparisons include scheme and port,
never wildcards. `X-Forwarded-Host` is not trusted by this check. Literal `Origin: null`
is always refused; malformed or mismatched origins are accepted only by the earlier
`Sec-Fetch-Site: same-origin` branch. Without `Origin`, `Sec-Fetch-Site: cross-site` or
`same-site` is refused; `same-origin`, `none` or absent metadata passes. Refusals are 403 JSON:
`{ "error": "Cross-site request refused" }`.

GET/HEAD/OPTIONS, requests without the cookie and requests carrying Authorization are
untouched by this guard, including the agents' Bearer-authenticated provider calls.
The update guard retains its 503 precedence and existing exemptions; those exemptions do
not bypass the origin guard. The terminal WebSocket retains its independent Origin check
in `server.js`. No database, configuration or agent-volume migration is introduced.
`scripts/test-csrf-origin.mjs` exercises the middleware with real `NextRequest` objects
and an isolated update-state directory, without a server, Docker or real credentials.

`scripts/test-route-auth.mjs` checks that each API handler calls its auth guard and returns
the denial before doing work. The test records the exceptions for login and session
bootstrap, Caddy certificate checks, and the provider gateway's own caller credentials.

The unused gateway provider OAuth route was removed: its GET polled a caller-selected
device flow and saved credentials, allowing login CSRF through navigation. Its device
flow configuration and interfaces were local to the deleted file. The provider configuration,
catalogue and proxy share `readProviderKeys`. The Gateway POST uses the same loader and
checks the file before saving.
The Subscriptions page's per-agent ChatGPT login remains a separate, active workflow.

**GET audit (2026-11-08):** the 74 remaining GET handlers in `app/api` were inspected
for direct and helper-driven writes. These existing side effects remain outside this
change's owned code files. Moving them requires coordinating readers, background job
completion, token issuance or bootstrap behaviour; no blanket GET blocking was added.
The locations below identify calls that can cause a side effect, conditional on the
existing job, configuration or legacy data. This is a static audit, without running
Docker actions or sending alerts.

| GET call site | Side effect and implementation |
|---|---|
| `app/api/system-health/route.ts:128` | With alerts enabled, `maybeSendAlert` writes `alert_state` even without Telegram credentials and can send stale-heartbeat or recovery messages (`lib/alerts.ts:44`). Report only: moving alert evaluation off this health read needs a coordinated change to monitoring. |
| `app/api/alerts/smoke/route.ts:16` | When alerts are enabled and smoke is allowed (development, or `REV4A_ALERT_SMOKE=true`), writes `alert_state` even in dry-run mode and can send Telegram messages (`lib/alerts.ts:44`). A method change needs a separate API compatibility change. |
| `app/api/agents/[id]/open-control-ui/route.ts:84` | Issues a single-use bootstrap token via `openclaw dashboard --json` (`lib/agent-devices.ts:251`). The navigation/redirect flow needs a coordinated replacement. |
| `app/api/agents/[id]/cold-backup/route.ts:45`, `app/api/agents/[id]/recreate/route.ts:44`, `app/api/agents/[id]/update/route.ts:32`, `app/api/agents/activity-summary/route.ts:61` | `coldBackupStatus` can finish an exited backup: delete a partial archive, start the agent and remove the backup helper (`lib/cold-backup.ts:188`, `lib/cold-backup.ts:211`). Activity summary can hit this if a listed running helper exits before its status read. |
| `app/api/agents/[id]/update/route.ts:32` | Failed/interrupted update reads schedule a bounded background recheck (`lib/agent-update.ts:758`), which can reapply runtime/provider configuration and mark a DB row resolved (`lib/agent-update.ts:584`, `lib/agent-update.ts:599`), or record a cron-retirement audit (`lib/agent-update.ts:626`). |
| `app/api/subscriptions/openai/login/route.ts:50`, `app/api/credentials/assignments/route.ts:41` | Login status and the assignment busy check can expire an overdue login and terminate its host/container CLI processes (`lib/subscription-login.ts:82`, `lib/subscription-login.ts:287`, `lib/subscription-login.ts:299`). They do not initiate login or save caller-supplied credentials. |
| `app/api/update-status/route.ts:85` | `readUpdate` can rewrite `update-state.json` to `done`/`failed` based on process/version/deadline evidence (`lib/update-state.js:213`). |
| `app/api/agents/[id]/backup/route.ts:43`, `app/api/agents/[id]/update/route.ts:32` | Legacy backup listing/existence checks create temporary `docker run --rm` helpers with a read-only volume mount (`lib/backups-volume.ts:83`, `lib/backups-volume.ts:117`). They do not delete backup data. |
| `app/api/gateway/provider/route.ts:144`, `app/api/gateway/provider/balance/route.ts:32`, `app/api/models/route.ts:40`, `app/api/agents/models-summary/route.ts:102`, `app/api/agents/[id]/model/route.ts:111`, `app/api/provider/v1/models/route.ts:32`, `app/api/costs/agent/route.ts:36`, `app/api/costs/usage/route.ts:39` | Shared key reads can tighten file permissions and create the parent directory to migrate configured environment keys into a missing `provider-keys.json`. They preserve unreadable content (`app/api/gateway/provider/keys.ts`). |
| `app/api/events/route.ts:12`, `app/api/session/route.ts:17`, `app/api/sessions/route.ts:21`, `app/api/sessions/[id]/route.ts:20`, `app/api/system-health/route.ts:66`, `app/api/metrics/alerts/route.ts:41`; lifecycle status reads listed above plus `app/api/agents/[id]/route.ts:155` and `app/api/agents/[id]/restore/route.ts:50` | Even read-only `openDb` calls first run shared bootstrap (`lib/db.ts:9`, `lib/db-bootstrap.mjs:65`): create/migrate schema and metadata, and remove legacy lineage tables when present. These are existing bootstrap effects, not caller-directed mutations. |
| `app/api/credentials/route.ts:14`, `app/api/credentials/[id]/route.ts:23`, `app/api/credentials/[id]/assignments/route.ts:58`, `app/api/credentials/assignments/route.ts:21`, `app/api/credentials/detect/route.ts:167` | First vault read can create/migrate credential schema and tighten file permissions (`lib/credentials/db.ts:15`, `lib/credentials/db.ts:104`). |

Routine in-memory response caches were not treated as persistent state changes.
Rechecking alert/notification senders found only the two GET callers of `maybeSendAlert`
listed above. It delegates to `sendTelegramMessage`; that sender's other production
caller is the daemon (`daemon.js:1525`), outside the HTTP GET handlers. Metrics alert
reads list existing alarms and snoozes; they do not send notifications.
`GET /api/update-check?check=1` also runs `npm view` (`app/api/update-check/route.ts`),
which can populate npm's disk cache. Starting the update requires POST.

### 3.2 Agent Container Template (`openclaw-agent-base`)

Docker image for every agent container.

**Contents:** See the live Dockerfile at
`agent-templates/base-image/Dockerfile` (authoritative source).
The image installs `openclaw`, `vercel`, `gh`, `jq`, `supabase`,
copies the entrypoint script, and applies baseline gateway config patches.

New volumes inherit the image's config defaults. The entrypoint runs
`openclaw doctor --fix --non-interactive` before starting the Gateway to initialize
per-agent state, including the shared auth-store setting, and apply migrations.
It runs when `/root/.openclaw/.rev4a-doctor-version` is missing or differs from the
running version. That includes the first boot with the new image for volumes that
only have the older `.last-version` marker. On success the entrypoint writes
`.last-version` for older images, then the new marker. Doctor and marker-write
failures are logged and retried on the next boot. The Gateway still starts.

The build tries the legacy heartbeat default (`agents.defaults.heartbeat.every: "0m"`)
in a separate patch. Only an accepted patch creates `/opt/rev4a-image/heartbeat-config`.
The entrypoint checks this image marker outside `/root` before filling a missing heartbeat
value. OpenClaw versions that moved heartbeat to Automations boot without that default.

From image build 7209169 (OpenClaw 2026.12.3), the entrypoint and gateway auth check use
`/usr/local/lib/rev4a/openclaw-config.js` to read the saved configuration. The reader
tries strict JSON first and loads OpenClaw's own JSON5 parser on a syntax failure.
The plugin path is patched first so the search provider can pass validation. If the
combined patch for the other defaults fails, the entrypoint reads the config again
and retries only the defaults that are still missing. An unreadable config skips
defaults and keeps the gateway's `--token` fallback.

The same build bounds the APT files that `rev4a-apt` copies into the volume at 1 MiB
per file, requires regular files, and checks both named and resolved paths against
`/proc`, `/sys`, `/dev`, and `/run`. It replaces a backup file symlink before copying
and skips symlinked parent directories inside the backup. `rev4a-packages-restore`
removes a saved copy under `/proc`, `/sys`, `/dev` or `/run` from the volume (a repair:
older images could save one, and it would otherwise reach every backup), and logs and
skips saved files over 1 MiB, a destination that is a symlink, and a destination whose
directory resolves into those paths or `/root`. Symlinked parents that lead elsewhere
are followed, matching the recorder (Debian is usrmerged). A key named by a saved source
can still restore at a custom path such as `/usr/local/share/keyrings/`.

A JSON5 `openclaw.json` does not stay JSON5: `openclaw doctor --fix` (first boot of each
OpenClaw version) and `openclaw config patch` both write the file back as strict JSON, so
comments and unquoted keys are lost; OpenClaw keeps the previous text in its
`openclaw.json.bak` ring. Before this build the entrypoint skipped the defaults for such a
file; doctor rewrote it anyway.

**Volume mounts (per agent):**
```
~/.config/rev4a/shared/shared-skills  → /data/.openclaw/shared-skills    (ro)
~/.config/rev4a/shared/rev4a-rules    → /root/.openclaw/workspace/.rev4a  (ro)
agent-{name}-data (named vol)         → /root                             (rw, per-agent persistent state)
```

All shared volumes are defined centrally in `lib/agent-setup.ts`
(`REV4A_VOLUMES`) and used by both the create and recreate API routes.
The base image seeds the `bootstrap-extra-files` hook and the shared skills directory.
After create, recreate, update or edit, `applyRuntimeConfig()` reads `openclaw.json`
under the agent's config lock and patches only missing settings. The rules step
accepts either the enabled hook with `.rev4a/*.md` or Rev4a's enabled
`agent-guidance` entry. The skills step requires `skills.load.extraDirs` to include
`/data/.openclaw/shared-skills`. A rules hook patch preserves the operator's paths.
OpenClaw replaces arrays with the patch value.
The Control UI policy requires the Host-header fallback and removes an allowlist
of exactly `["*"]` and any `dangerouslyDisableDeviceAuth` key.

A step that times out can get up to three background attempts after `/startupz`
answers, with pauses of 30 and 60 seconds between attempts. The loop checks that
the agent is running and waits for lifecycle work in 15-second intervals, up to
10 minutes of busy waiting without spending an attempt. It checks ownership again
after reading the config and before writing. The first pass and each retry use a
separate config-lock hold for the snapshot and each patch. The origin policy
keeps its own read and origin-dependent patch in one hold.

An unreadable file triggers the original patch sequence on the first pass. A
background attempt needs a readable snapshot before it patches a timed-out step.
A successful read must confirm all required settings before the loop logs success.
If verification fails, the warning uses the last readable snapshot or the timed-out
steps. Each agent has one retry loop at a time. Unprocessed work queued by a later
call starts a new loop after the current one ends. The lifecycle caller receives
the first-pass failures immediately.

**Injected environment variables:**
```
AGENT_NAME=<agent-name>
AGENT_TEMPLATE=<template>
OPENCLAW_GATEWAY_TOKEN=<shared agent token>
TZ=Europe/Rome
```

> **Note:** Provider API keys are never injected into agent containers. Agents use the Rev4a provider gateway at `http://host.docker.internal:3740/api/provider/v1` (resolved via `detectProviderGatewayUrl()`).

### 3.3 AI Provider Gateway (implemented)

The Provider Gateway is fully implemented and operational. Agent containers
point to the Rev4a provider proxy instead of using direct API keys.

**Flow:**

```
Agent Container          Rev4a Gateway              Provider API
     │                         │                         │
     │ Authorization: Bearer <agent-proxy-token>             │
     │ POST /api/provider/v1/chat/completions            │
     │ model: rev4a/deepseek-flash                     │
     │────────────────────────>│                         │
     │                         │ POST /v1/chat/completions│
     │                         │ Authorization: Bearer <real-key>
     │                         │────────────────────────>│
     │                         │       response          │
     │                         │<────────────────────────│
     │       response          │                         │
     │<────────────────────────│                         │
```

**Key characteristics:**

- The Rev4a server in `app/api/provider/v1/` acts as an OpenAI-compatible proxy
- Authentication verifies a per-agent HMAC token derived from the `rev4a` entry
  of `data/provider-keys.json`; shared-key and `REV4A_API_KEY` callers remain supported
- Model lists (`GET /api/provider/v1/models`) return an empty list on invalid
  or missing token, preventing information leakage
- Chat requests (`POST /api/provider/v1/chat/completions`) return 401 on
  invalid or missing token
- API keys live only on the Rev4a server (in `data/provider-keys.json`),
  never inside agent containers
- The Gateway page (`/gateway`) provides a UI to manage provider keys and
  sync them to agent containers via `PUT /api/gateway/provider`
- The proxy meters every call per agent using the authenticated id from
  `r4a1.<agentId>.<mac>` (`lib/agent-proxy-token.js`, full HMAC-SHA256 rooted in the
  shared key). The id must be known in `agent_cost_sources`, otherwise it meters
  as `unknown`. This historical set retains deleted ids, which still receive attribution
  exactly like legacy headers naming them. Deletion removes the container holding the
  token, without revoking a copied token; rotate the shared key to revoke all agent
  tokens, then sync running agents for fresh credentials (stopped containers also sync).
  A token caller's `x-rev4a-agent` header is ignored. Sync still writes
  it for compatibility; only shared-key/`REV4A_API_KEY` legacy calls trust it. Each finished call (status, the provider's own
  token counts, the price in force at that moment) is added to `proxy_usage_hourly` in `costs.db`,
  one row per hour, agent, provider and model. Metering is best effort and off the response path,
  and bounded: a locked `costs.db` costs at most about 200 ms, then metering is skipped for 60 s.
  Legacy header ids the daemon does not know yet are accepted up to 200 distinct ones per process per hour.
  Token identities never use that allowance. The background startup provider sync
  migrates running and stopped agents idempotently. Rollback to `v1.24.0` restores shared keys through
  its startup sync, with skipped/failed agents needing a later successful sync/patch.
  See the SEC-20 update notes in PROVIDERS.md.

The dashboard can accept connections while the startup provider sync is pending. The
same fleet sync serves Sync All, key saves, model toggles and scheduled price
changes. Agent file reads and writes are asynchronous and up to three agents sync at a time. A call
made during a run waits for a shared follow-up run, so a saved change gets a run
that starts after the save. Results are reported in fleet discovery order.
The sync treats Docker CLI discovery as failed if its client hits the deadline,
including on exit code zero. The sync's own Docker CLI calls send SIGTERM at their
deadline and SIGKILL five seconds later if the client is still running.

See [GATEWAY.md](dev/GATEWAY.md) and [PROVIDERS.md](dev/PROVIDERS.md) for
detailed documentation.

---

## 4. Credential Management (Vault)

Two separate stores:

- **Provider API keys** — `<data dir>/data/provider-keys.json`, used by the Rev4a
  provider proxy.
- **Third-party service credentials** — `<data dir>/data/credentials.db` (SQLite),
  managed from the Credentials page. Seven providers: `github-pat`, `trello`,
  `vercel`, `supabase`, `notion`, `mongodb`, `cloudflare` (`lib/credentials/providers.ts`).

Most provider secrets in `credential_secrets.payload` are raw JSON and can be revealed
by an authenticated operator. Cloudflare's payload is authenticated and encrypted
with AES-256-GCM and its OAuth tokens are excluded from Reveal.

**Delivery is explicit and per agent.** Creating an agent installs nothing. The table
`credential_assignments(profile_id, agent_id, enabled, mode, synced_at, last_error, pending_removal)`
records which credential is switched on for which agent (`agent_id` is the container
name); `mode` is `env` (implemented) or `protected` (reserved).

Enabling a stored-token assignment (`lib/credentials/delivery.ts`, pure parts in
`lib/credentials/native.ts`) runs, through `docker exec` with argv arrays:

1. `openclaw --version` must be 2026.9.0 or newer (Trello and MongoDB require 2026.9.9: Trello's image ships the `jq` its skill needs, MongoDB is the only release it was verified on);
2. `openclaw secrets store set NAME --kind env --value-file -` per environment name, the
   value on stdin (never in argv);
3. one `openclaw config patch --stdin` for `skills.entries.<skill>` (`apiKey` SecretRef
   when the skill declares a primary env, `env` map for Trello, plain `enabled` for GitHub);
4. `openclaw secrets reload` with `OPENCLAW_GATEWAY_URL=ws://127.0.0.1:3000` in the exec environment. OpenClaw 2026.10.x uses the Gateway for config patches and secret-store writes and removals. Rev4a runs these commands and reload through `lib/gateway-cli.ts`, which reads the token inside the container. It uses `/root/.agent-token` when present and otherwise keeps the container's `OPENCLAW_GATEWAY_TOKEN`, following the entrypoint's precedence. Store values and patch bodies stay on stdin.

MongoDB (`lib/credentials/mongodb.ts`) checks `/root/.local/bin/mongosh` with one fixed command before step 2. A launcher belongs to the managed install when its own symlink text names `/root/.local/lib/node_modules/mongosh` or a path inside it, even when the link is broken. Relative link text is resolved against `/root/.local/bin` before following any symlinks. Rev4a installs its pinned 2.13.0 if the launcher is absent or the managed copy lacks a regular executable target or the pinned package version. Installation allows five minutes. Rev4a leaves launchers outside that package in place. Switch-on runs an outside launcher with `--version` and a 30-second timeout. It requires a standalone version line reporting 2.0 or later and reports that version in the result and journal. An older or broken launcher stops delivery before the skill or store entries are written. Detection shares the filesystem check and reports an outside installation without running it.

Rev4a then deploys the shared skill `rev4a-mongodb` to the host's shared skills directory (`ensureRev4aSkill()`), writes the store entry `REV4A_MONGODB_URI` and the skill entry, reloads, and asks `openclaw skills info rev4a-mongodb --json` whether the skill is eligible (60 s). When the skill is ineligible or the answer cannot be read, switch-on fails and removes both entries. An eligibility timeout fails the switch-on and leaves the entries in place for a retry. Switch-off removes both entries and keeps `mongosh`. The journal records native switch-on failures as a single redacted line, masking secrets before shortening the message. An unreadable stored credential produces a fixed error on switch-on and re-apply. Detection logs that fixed error and skips the affected profile when matching hashes. A SQLite error still fails the detect request.

Credential config patches and secrets reloads allow 150 seconds each. Native and managed
commands default to 30 seconds. The GitHub enable RPCs set a 60-second client timeout and
a 90-second host exec timeout. After a config-patch timeout, a direct config-file read
(5 seconds, no Gateway call) confirms the sent values before delivery continues. An
unconfirmed patch or reload returns a clear retry message, with redaction preserved.
There is no request-wide timeout on self-hosted Rev4a: the route's declared
`maxDuration = 300` is a serverless setting. A slow switch can take a few minutes
(and longer for a MongoDB install or queue wait); the UI keeps its loading state throughout.
The config lock is held until every exec transport returns or is killed, including fallback
retries, so an older delivery cannot resume writing after the next queued writer starts.

Once the background startup provider sync settles, `instrumentation.ts` starts
credential timeout repair and the retry timer. Repair checks running agents for enabled assignments whose
`last_error` contains "timed out or was killed" or "exit 137", and enabled GitHub
assignments with the previous "failed — command output hidden" error. One agent at a time, it waits
for the agent's Gateway (up to 2 minutes; otherwise it is left for the next start), then
switches each of those credentials on again through the Switch's delivery path,
so a success supersedes the other credential of that provider. When two credentials of the same
provider timed out on one agent, neither is repaired (which one the user meant is unknown) and a
line says to choose in Credentials. The legacy GitHub repair checks ownership and
skips assignments whose sibling of the same provider is pending removal or is enabled
with an error or no recorded delivery. It rechecks those conditions under the config
lock. The outcome is logged per agent.
A failed delivery stores the new error. If it still matches the timeout selector,
startup repair can retry it again at the next start. Failure to repair the legacy GitHub
error adds the prefix `GitHub credential re-apply failed. `, which the startup selector
skips for GitHub. The periodic retry timer can still select a transient error with that
prefix. Success clears `last_error`. Stopped agents retain their usual start-time re-apply.
No schema, secret payload, provider key file, environment file or volume format changes.

Two providers skip the environment entry, because it cannot work
(`lib/credentials/managed.ts`):

- **GitHub** (`github-pat`): `GH_TOKEN` and `GITHUB_TOKEN` are in OpenClaw's
  `host-env-security` override-blocked list, so a store `env` entry with either name is
  dropped before any command runs and `gh` stays logged out. The delivery writes a one-use
  `github-setup-<32hex>` handoff to the secret store and calls `tools.github.configure`
  (`mode: managed`) over the Gateway RPC; OpenClaw validates the PAT, writes a private `gh`
  profile under its own credentials directory and keeps only `tools.github.profileId` in
  config (which sets `GH_CONFIG_DIR` on each Gateway exec). Disabling calls the same RPC
  with `mode: inherit`. The bundled `github` skill is still switched on.
  Every configure call makes OpenClaw write a new profile, so an automatic delivery
  (lifecycle re-apply, retry, startup repair, secret edit) whose token is already the agent's
  active managed identity is skipped; the Switch, Redeliver and the legacy sync route pass `userRequested` (`force`
  for `githubEnable`) and always deliver, so they can replace a profile OpenClaw finds corrupt or
  insecure. For the skip, Rev4a reads the current
  `profileId`, runs the profile digest script inside the container (it prints only the first
  12 hex characters of the token's SHA-256) and compares that with `hashToken(token)` on the
  host. A match writes no handoff and calls no RPC (`githubEnable` returns `unchanged` and
  logs one line); an unreadable config, no profile, a failed, empty or slow read (5 s) or a
  different digest delivers as before. The skill switch and the stale `env` entry removal
  still run. A replaced or switched-off token's profile stays on the agent volume until that
  agent's next Gateway restart (OpenClaw removes retired profiles then; an agent restart
  does it); only revoking the token on GitHub revokes it at once.
- **Vercel**: the CLI resolves its scope from the account default team and, for a
  `northstar` account, forces it even when `config.json` names another team, so a
  `VERCEL_TOKEN`-only environment inherits a default team the token may not reach and every
  command fails. The delivery discovers an accessible team from the Vercel API and writes
  the CLI's own `auth.json` + `config.json {currentTeam}`.

Switching off a secret-store credential runs `openclaw secrets store rm --yes NAME`, the same patch with `null`, and reload. GitHub also drops its managed override, and Vercel switch-off removes the Vercel CLI files. The agent's own GitHub, Supabase, Trello and Notion login files are preserved.
Every step is attempted even when one fails; any failure keeps the row in `pending_removal`
with `last_error` (retried at re-apply, blocks deleting the credential), never thrown out of a
batch. The removal runs only for a row that is enabled or pending: a sibling replaced by
another profile of the same provider shares the environment names and is left alone. Error
texts are stripped of the secret values (raw, trimmed and JSON-escaped forms).
Once the background startup provider sync settles, Rev4a checks the existing assignment errors. Running
agents with a token mismatch get up to two minutes for the Gateway to become ready before
Rev4a retries pending removals for native providers, then eligible mismatched switch-ons.
Each mismatch repair re-checks running state, ownership and the assignment error under the
agent config lock. Busy agents and agents whose ownership cannot be verified are skipped.
A pending removal clears without a container write when another enabled credential of the
same provider has a recorded delivery. A mismatched switch-on is retried only if it is the sole enabled assignment of its
provider. A timeout candidate of the same provider keeps its existing priority. Stopped agents
use their normal start-time re-apply.
Calls on one container are serialized on the agent's config lock (below) because the patch rewrites openclaw.json.
`applyRuntimeConfig` starts, in the background and
without delaying the caller, a re-apply of the agent's assignments (enabled ones delivered
again, pending removals retried) after create, recreate, update and edit; the restart and lifecycle routes do the same after a restart or start, and restore and rollback do so after a successful start once the Gateway is ready. Credential changes on
a stopped or busy agent are refused (409) when they write into the container; an intent-only removal changes Rev4a's table without a container write. The store and `openclaw.json` live on
the agent volume. Environment entries reach Gateway-hosted exec but not the Codex native
shell. Deleting an agent deletes its assignments. A successful switch updates the profile's
`last_synced_at`/status and writes `sync`/`desync` audit entries. Failed delivery changes status but leaves `last_synced_at` at the last successful delivery.

**Rollback.** Before rolling Rev4a back below 1.17.0, switch credentials off here to remove
the secret store entries and managed GitHub identity from the agent volume. Protected mode
(`kind: secret` plus an egress proxy) is a separate decision.

**One write queue per agent for `openclaw.json`.** Several things write that file:
`openclaw config patch` (runtime config in `lib/agent-setup.ts`, the Rev4a provider block in
`app/api/gateway/sync.ts`, the model changes in `lib/subscriptions.ts`, credentials in
`lib/credentials/delivery.ts`) and whole-file rewrites (agent create, which includes the runtime config and the provider block, `PUT /api/gateway/agent`,
the Telegram channel in `lib/channelManager.ts`, and `syncAllAgents`). All of them run through
`withAgentConfigLock(container, fn)` in `lib/agent-config-lock.ts`: one promise chain per
container on `globalThis` (every route bundle shares it), a failure never blocks the next
writer, a holder past 2 minutes is logged. A rewrite reads and writes inside the same hold.
The lock is not re-entrant: code inside it must not take it again for the same container.
Different agents have independent queues. Fleet sync awaits each read and write
while holding that agent's lock. It skips an agent while an update or recreate of it
runs (each writes the Rev4a provider block itself when it ends) or a cold backup runs. It also
skips an agent during an edit (which writes the block only when the agent is on), a restore (which writes the block only once the restored Gateway is ready) or a subscription sign-in (whose
CLI rewrites `openclaw.json` outside the config lock), and runs one more fleet sync once that ends:
a shared timer checks every 15 s and gives up after 2 hours with a log line. Each check is made
again before reading and before writing. A power action or a limit change does
not write `openclaw.json` and does not skip the agent. The config
lock coordinates config writers. A backup can still be admitted after the final
check while Docker is completing the write. Test: `npm run test:agent-config-lock`.

Whole-file rewrites of running configs and container skill saves share
`lib/container-file-write.ts`. The script stages stdin in a unique temporary
file in the target directory, checks the UTF-8 byte count, sets the original
mode (0600 for a new file), and renames it over the target. Telegram connect and
disconnect use the async writer and treat a host-side deadline as a failure even
when the Docker client exits successfully. For stopped-agent
sync, Docker copies the file in and Rev4a verifies it by reading it back. Only a
read-back that shows a damaged file triggers a copy and verification of the
original bytes; an unchanged or unreadable file is reported and left alone.

`GET /api/credentials/detect` reports which credentials each container really holds, and the
Credentials page drives its switches from it: the container is the source of truth, `credential_assignments`
is only Rev4a's intent (re-applied after create, recreate, update, edit, restore, rollback, start and restart). The one probe
exec per container (`PROBE_SCRIPT`, fixed text) reads the stored-token deliveries with one constant `node -e` script
(`DIGEST_SCRIPT`) that runs inside the agent and prints hashes only: the OpenClaw secret store (table
`secret_store_entries` of `~/.openclaw/state/openclaw.sqlite`, read-only; not the CLI, which masks some values),
the managed GitHub identity (`agents.entries.main.tools.github.profileId` of the parsed `openclaw.json`, then that profile's `hosts.yml` under
`~/.openclaw/credentials/github/agents/*/<profileId>/`), and the Vercel `auth.json`.
The hash is `hashToken` (SHA-256 of the trimmed value, 12 hex characters), so no raw token ever leaves
the container nor reaches Rev4a's logs; the parser (`lib/credentials/detect.ts`) matches hashes to the stored
profiles. The script ends each read with a marker (`store-ok` after the secret store, including an older database without the table; `digest-ok` as the last line): without them the answer for those providers is `present: null` (unknown), never "holds nothing". After a start, restart, create, recreate, update, edit, restore or rollback, `reapplyWhenReady` polls `/startupz` for up to
10 minutes and then re-applies; a Gateway that never gets ready is recorded as `last_error` on each enabled
assignment (only `last_error`: a row already delivered keeps `synced_at`; nothing is recorded if the container stopped while waiting).
The Next.js server also runs a background credential retry timer (`lib/credentials/retry.ts`) for transient switch-on failures, with Gateway readiness checks and a six-attempt cap.

**Planned:** encryption at rest for the remaining stored credentials, and the protected delivery mode.

### OAuth MCP credentials

Rev4a is the OAuth client for Cloudflare. Credentials starts a profile-level sign-in with dynamic client registration and PKCE. The pending sign-in expires after ten minutes, and only the hash of its state is saved. The callback authenticates with that state. It works without a dashboard cookie, including when a cross-site redirect omits the Strict cookie. A plain HTTP dashboard on a non-loopback address uses a loopback redirect and lets the operator paste the callback address into the same profile.

Cloudflare access and rotating refresh tokens live in the encrypted vault payload. A process-wide queue per profile serializes refresh, reconnect, and revocation. A reconnect saves the replacement grant before it attempts to revoke the previous one. Disconnect and Delete clear the grant and assignment hashes, then revoke the grant before agent config cleanup. The envelope keeps a plain revocation warning flag across writes whenever revocation has not been confirmed. Delete retains a disconnected profile when re-apply still needs it for pending cleanup.

The assigned OpenClaw server calls Rev4a's streamable HTTP MCP proxy directly through the Docker host gateway. The agent holds an independent per-assignment bearer in its static headers. Rev4a validates its stored hash before checking the assignment row and the profile connection. The proxy uses the Cloudflare access token upstream, passes through MCP session headers, and streams responses. Switching off removes the hash and ends open streams before waiting for the agent config queue. Rev4a checks the effective server URL for ownership and detection. Lifecycle reapply keeps a bearer whose raw-file digest and agent ID match the assignment at the current proxy URL. When the bearer must change, Rev4a verifies the agent write before changing the vault digest. Reapply retries pending removal and clears restored Rev4a entries without an enabled assignment. The shared `rev4a-cloudflare` skill requires `mcp.servers.cloudflare`.


### Subscriptions (ChatGPT / Codex, Claude / Claude Code)

A ChatGPT Plus or Pro account is connected **per agent**, with OpenClaw's device-code login (`openclaw models auth login --provider openai --device-code`). The resulting OAuth profile lives in the **agent's volume** (where OpenClaw's `auth.sharedStore` marker says: `~/.openclaw/state/openclaw.sqlite` for `state-db`, `~/.openclaw/agents/main/agent/openclaw-agent.sqlite` for `legacy-main` or no marker), so it survives restart and recreate; **Rev4a never stores or sees a token** (there is no table and no file for it). The access token lasts about 10 days and OpenClaw refreshes it itself.

On OpenClaw 2026.10.x, the login runs through the agent's Gateway. The shell from
`lib/gateway-cli.ts` exports the token from `/root/.agent-token` before starting the
login, overriding any stale `OPENCLAW_GATEWAY_TOKEN` left in the container environment
after a rotation. With no file, the login inherits the container environment.

The login runs as an in-memory job (`lib/subscription-login.ts`, one per agent): after the agent's Gateway reports ready, `docker exec` runs the command under `script -e -qfc` (it needs a TTY; `-e` returns the child's exit code, because util-linux `script` 2.38 exits 0 whatever the child did) bounded by `timeout 900` (a job counts as expired 900 + 60 s readiness + 60 s tail = 1020 s after it started, even if its `docker exec` hangs), and the output (ANSI, spinner redraws, possibly one character per line) is parsed by `lib/subscriptions-parse.js` into a link, a code and an outcome. The device code is 4 characters, a dash and 5 characters (`LBVC-84CXA`); the parser accepts it only after the link and only once another character follows it, so a code still arriving is never frozen half-read. Starting registers a placeholder job before the first await and takes the per-agent lock shared with disconnect, so two POSTs cannot start two logins; a POST on an agent whose login is running returns that job. Before spawning, a kill script clears a stale login process left by a lost job (it matches only `models auth login --provider openai --device-code`). The outcome is settled in this order: OpenClaw's own failure message, `timeout`'s 124 (expired), then exit 0 plus a confirmed OAuth profile (connected). The job does not wait for the exit when it can avoid it: as soon as the output says OpenAI completed, it confirms the profile with the fast status read and reports connected (the CLI then spends several more seconds rewriting the config and checking the default model). Until that process exits the agent stays busy for recreate, update and edit, and a disconnect started meanwhile waits for the exit (bounded) before it writes the config. A dashboard restart loses the job; the in-container `timeout` bounds the orphaned process. While a job runs the agent counts as busy (`lib/agent-busy.ts`). Status comes from one `docker exec node -e` inside the agent (`STATUS_SCRIPT` in `lib/subscriptions.ts`, about 0.5 s): it opens the state database read-only, reads OpenClaw's `auth.sharedStore` marker in `config_machine_state` and follows it exactly as OpenClaw does (no version check): `state-db` → row `authProfiles.store`; `legacy-main` or no marker → table `auth_profile_store`, row `primary`, of the main agent database (`OPENCLAW_AGENT_DIR` when set). An invalid marker is the fixed failure "auth store location unreadable"; the marker is read again after the store and a marker that changed meanwhile (doctor relocating the store) is read once more, then reported as locked (retried). It also reads `openclaw.json` and prints one JSON line with the profile id, email, plan (`chatgptPlanType`), expiry and the model. `access`, `refresh` and `accountId` are never copied, and `parseStatusJson` drops any other key, so **the tokens never leave the container**. An agent with no `node:sqlite`, no state database or no `config_machine_state` table is answered `{"unsupported":true}` by the script and refused with one message ("This agent is not on a supported OpenClaw version (2026.12.x or 2026.10.x or 2026.9.x). Update it first.", 409), unless the image's version cannot be told (a Docker call that times out, or an image without a version): that is "the agent is still starting", a retryable failed read, never an unsupported refusal. The image's version is compared by major.minor against the supported 2026.12, 2026.10 and 2026.9 lines; a read that fails throws "Could not read this agent's subscription status: <reason>" (503), where `<reason>` is a fixed phrase (the script prints one category to stderr, never the exception text). A failed read is retried up to twice (1 s, 2 s; a timeout once at most; worst case about 27 s), and the login's final confirmation says "The login may have succeeded but the agent could not be read" rather than "holds no account" when the read still fails. There is no CLI fallback. Per-agent status is not cached: each row of the page reads its own agent (the container list behind it is cached 5 s, so N parallel rows share one `docker ps`). Connect refuses an agent whose read is unsupported (409) or fails (503). Disconnect reverts the defaults model and the `main` entry of `agents.list` in one verified config patch when either needs to change. It then removes every matching ChatGPT profile in one Gateway RPC (`openclaw gateway call models.authLogout --params {provider, profileIds}`, under an in-container `timeout 60`; the `models auth logout` CLI is refused while the Gateway runs on 2026.10.10), and reads the profiles back (a timed-out `docker exec` resolves with no output and leaves the process running), then stops the Codex runtime: OpenClaw runs the ChatGPT models through the Codex app-server (installed on first use under `~/.openclaw/npm/projects/openclaw-codex-*`, about 336 MB per agent; one app-server per session that used the subscription) and the gateway keeps it running after a sign-out, so `STOP_CODEX_SCRIPT` (fixed text in `lib/subscriptions-parse.js`) ends those processes. Verified on 2026.9.3: the gateway stays healthy and the next subscription turn starts a new app-server by itself, so no gateway restart is needed. Model discovery uses `models list`. Each provider shares one model CLI read per account and generation. A list is fresh for 10 minutes and can be reused under 60 minutes old as readers trigger a background refresh. The response reports the oldest read time among lists that supplied a returned model after deduplication. Disconnect is an in-memory background job (`lib/subscription-actions.ts`, 202 and polling, one per agent, under the same lock; a running job makes the agent busy). There is no model job: the agent's model is chosen in the MODEL section of the agent panel and saved through `PUT /api/gateway/agent` (the model panel's writer of `agents.defaults.model`; disconnect and the login CLI itself also write it).

**Usage limits.** The Codex quota (a 5-hour and a weekly window) belongs to the ChatGPT account, not to an agent: every agent signed in with it and the owner's own Codex use draw from the same windows. So `lib/subscription-usage.ts` reads it once per account email, from one running connected agent (found with the fast status read, cached 60 s), with `openclaw status --usage --json` run as `timeout 120 sh -c 'OPENCLAW_GATEWAY_URL=ws://127.0.0.1:3000 openclaw status --usage --json'` (11 to 50 s on a slow host, about 360 MB; the host-side deadline is 130 s, and empty output is a failure). `lib/subscriptions-parse.js` (`parseUsageStatus`) keeps only the `openai` provider's email, plan, window label, percent and reset time. Both providers keep quota readings fresh for three minutes per account. A connect or disconnect drops the model lists and the Claude quota readings; a ChatGPT quota reading stays, because the quota belongs to the account, but a ChatGPT failure cached before the change is not served. Readers can get a good quota reading under 30 minutes old while one shared background read refreshes it. If a refresh fails, the cache keeps any reading that is still under 30 minutes old at completion and waits three minutes before a background retry. If there is no usable reading at completion, it caches the error for three minutes. The response includes the read time and flags for stale quotas and background refresh. `refresh=1` waits for a read started after the request and reports any failure for that account.

**Claude usage.** OpenClaw does not report Anthropic usage for a Claude Code login.
`lib/subscription-claude-usage.ts` runs the fixed local `claude -p /usage` command with JSON
output in one running connected agent per account through `lib/claude-probe.ts`. The command
spends zero plan tokens. Quota windows and advice use the shared quota cache policy. The local
command cannot see the terms notice. A separate
in-memory register keeps the latest answer from a real call, whether from the Haiku probe or
the connect check. Calls take a sequence number at start so late answers cannot replace newer ones.

Rev4a uses Haiku on the first read after server start, every 30 minutes after a "not required"
answer, and at most once per 60 seconds while a notice is pending. Ordinary callers reuse a
failed probe for three minutes. An ordinary request with usable quotas answers while a terms
check runs. When a failed `/usage` read falls back to Haiku, a forced request uses a probe
started after the request. An explicit
`terms=1` check joins a probe in flight or can start a new one every 10 seconds per account.
The latest register entry determines whether the account returns `terms-required`. A failed
explicit check returns a check error and preserves the register. A check with quota windows
fills a missing or failed cache entry. See [subscription usage](dev/API-REFERENCE.md#get-apisubscriptionsusage).

Claude Connect reports success after the config steps, then starts the account's shared Haiku probe in the background. It preserves stderr and reports windows from
`rate_limit_event`, a terms notice, or a failure, including when its 60 s deadline expires
after printing an event. A notice adds `termsRequired: true` to the connected login view.
Once the code is submitted, the job finishes even if the dialog closes. Rev4a directs the user
to claude.ai to complete Anthropic's own account flow.

A subscription model is used as `agents.defaults.model.primary = openai/<id>` (or as a fallback), chosen in the agent panel next to the Rev4a proxy models; when it is chosen as primary on an agent with no fallbacks, the panel pre-fills the former primary as `fallbacks[0]` (the operator can remove it). So when the account's Codex usage limit is reached ("You've reached your Codex subscription usage limit"), OpenClaw falls back by itself to the `rev4a/<model>` through the Rev4a proxy. The quota is the account's, **shared with the owner's own Codex use**. Nothing in this feature writes `models.providers.*`.

**Claude (Pro/Max), server side (FEAT-25b).** A second provider entry (`anthropic`, "Claude (via Claude Code)") is served by `lib/subscription-claude.ts` and `lib/subscription-claude-parse.ts`. Sign-in must complete in Anthropic's own flow: Rev4a installs Claude Code in the agent on the first connect (Anthropic's installer, `/root/.local/bin/claude`, in the agent's data volume), starts `timeout 600 script -e -qfc "claude auth login" /dev/null` with stdin piped, shows only the link it recognises (`https://claude.com/cai/oauth/authorize?` or `https://claude.ai/oauth/authorize?`), takes the code the operator pastes exactly once, writes it to that process's stdin and drops it — it is never stored in the job, logged, or returned in a view, an error or a response. Claude Code exchanges the code and keeps the tokens; no route reads a Claude credential file and there is no setup-token method. On exit 0 the job reads `claude auth status --json` and, when the account is a Claude plan (`authMethod` `claude.ai`), writes `agents.defaults.models['anthropic/*'].agentRuntime.id = 'claude-cli'` with `openclaw config patch --stdin`, reads it back and reports connected. Status is one `node -e` exec per row (binary, `--version`, `auth status --json`, and the two config keys), the state is `not-installed` / `signed-out` / `route-off` / `connected` / `needs-reconnect`, and disconnect reverts the `anthropic/` model refs and removes exactly that rule (nulling `models` when it was the only key) in one patch. A config-only read verifies the patch before Claude Code runs `auth logout`, and a full status read confirms sign-out. The job is in memory, one per agent, bounded by a 1560 s deadline while starting, installing or waiting (verifying and connecting are bounded by their own operation timeouts), and makes the agent busy like the ChatGPT login; disconnect is a `claude-logout` job in `lib/subscription-actions.ts`. Since FEAT-25c the Subscriptions page shows it as a second accordion, marked Experimental, with a guided connect modal (`app/subscriptions/ClaudeConnectModal.tsx`, chosen by the registry's `loginKind: 'link-code'`); `getProviderList()` announces `openai` then `anthropic`.

## 5. Lifecycle Orchestration

### Agent spawn flow

```
Rev4a Dashboard UI
       │
       │ Click "New Agent"
       ▼
┌──────────────────────────────────────┐
│ 1. Template selection                │
│    - Choose a template               │
│    - Configure model, workspace, etc │
└──────────────┬───────────────────────┘
               │
               ▼
┌──────────────────────────────────────┐
│ 2. Rev4a generates OpenClaw config │
│    - Takes template                  │
│    - Injects providers from vault    │
│    - Injects service tokens          │
│    - Writes to /docker/shared-config │
└──────────────┬───────────────────────┘
               │
               ▼
┌──────────────────────────────────────┐
│ 3. Rev4a spawns Docker container   │
│    - docker run openclaw-agent-base     │
│    - Env vars + volumes              │
│    - network: rev4a-net            │
│    - CPU/RAM limits                  │
└──────────────┬───────────────────────┘
               │
               ▼
┌──────────────────────────────────────┐
│ 4. Container self-configures         │
│    - Reads config from shared-config │
│    - Runs healthcheck                │
│    - Registers on Rev4a API        │
└──────────────┬───────────────────────┘
               │
               ▼
┌──────────────────────────────────────┐
│ 5. Agent ONLINE                      │
│    - Appears on dashboard            │
│    - Ready to receive tasks          │
└──────────────────────────────────────┘
```

### Implemented API endpoints

```
POST   /api/agents/create          Create new container agent (template + model)
DELETE /api/agents/{id}            Destructive: remove container + volume + backups
POST   /api/agents/{id}/restart    Restart container
POST   /api/agents/{id}/recreate   Rebuild on the agent's own version (volume preserved)
GET    /api/agents                 List all agents (Docker containers with AGENT_ID)
```

Agent Delete and the per-agent model route resolve containers through the asynchronous
Docker Engine API. They inspect by agent ID first and require a matching `AGENT_ID`
label. A miss falls back to a label-filtered list that includes stopped containers,
which also finds older agents whose Docker name differs from their ID.

Delete holds the agent's lifecycle claim from lookup through cleanup, so competing
operations on that agent receive `409`. The asynchronous Docker CLI removes the container
and then its own persistent volume, leaving the dashboard free to serve other requests. The
removals go through the CLI, which honours `DOCKER_HOST` and Docker contexts as the
synchronous commands did. The lookup before them uses the socket client, like the Agents
list: it follows a `unix://` `DOCKER_HOST` and the current context, but not a `tcp://` one
(tracked with the shared Docker snapshot work). A public-port cleanup or Domain sync still running at its deadline
continues in the background after the claim is released.

---

## 6. Shared Volumes

### Shared Skills (`~/.config/rev4a/shared/shared-skills`)
```
~/.config/rev4a/shared/shared-skills/
  my-custom-skill/    # promoted from an agent workspace
    SKILL.md
  another-skill/
    SKILL.md
```

Skills are stored in a flat structure (no subcategory folders like `core/`, `ops/`, `dev/`).
This keeps the layout simple and avoids hierarchy debates at this stage.
**Permissions:**
- Rev4a host: rw (writes during promote, reads for listing)
- Agent containers: ro (mounted at `/data/.openclaw/shared-skills`)
- Owner: uid 1000 (node), group: 1000, mode: 2775 (setgid)

**Auto-configuration:**
- The agent base image (`openclaw-agent-base`) pre-configures `skills.load.extraDirs: ["/data/.openclaw/shared-skills"]` so every new agent discovers shared skills automatically.
- `applyRuntimeConfig()` from `lib/agent-setup.ts` checks for this directory after create, recreate, update and edit.
- Rev4a's own shared skills live in the package under `rev4a-skills/<name>/SKILL.md` (including `rev4a-mongodb` and `rev4a-cloudflare`). `rev4a serve` copies each one into this directory at start when its text differs (`ensureRev4aSkills()` in `bin/rev4a.js`). MongoDB and Cloudflare switch-on also deploy their skill through `ensureRev4aSkill()` in `lib/rev4a-skills.ts`. Other skills in the directory are never touched; nothing is copied into a container.
- No manual setup: `rev4a serve` creates both shared directories during
  preflight (`ensureRev4aRules()` in `bin/rev4a.js`). They live under
  `REV4A_DATA`, so a plain `mkdir` suffices — no `sudo`, no permission
  bits to set.

> These directories used to live at `/docker/shared-skills` and
> `/docker/rev4a-rules`, which needed `sudo` on Linux and could not exist at
> all on macOS — the root volume is a sealed APFS system volume, so `/docker`
> is not creatable even as root, and agent creation failed with
> `mounts denied`. Being under the user's home also puts them inside the
> directories Docker Desktop shares with its Linux VM by default, so bind
> mounts work with no extra configuration.
>
> Upgrading an existing install: move any promoted skills from
> `/docker/shared-skills` into the new location, then hit **Recreate** on each
> agent so its container picks up the new mount source. Containers freeze
> their mounts at creation time, so running agents keep using the old path
> until recreated. `rev4a-rules/AGENTS.md` needs no migration — it is
> regenerated from the package on every start.

### Rev4a System Rules (`rev4a-rules/`)

Versioned in the repo at `rev4a-rules/AGENTS.md`. Deployed to
`~/.config/rev4a/shared/rev4a-rules/` on every `rev4a serve` startup via
`ensureRev4aRules()` in `bin/rev4a.js`, with an atomic rename when the text
changes. Every agent container mounts the same file read-only. Create seeds the
`bootstrap-extra-files` hook. OpenClaw's Codex runtime filters the extra
`AGENTS.md` out of that hook, so Rev4a uses the bundled `agent-guidance` plugin
to load the rules for both runtimes, including sub-agents and regular and light
cron sessions.

`lib/rules-delivery.ts` checks running agents sequentially two minutes after the
dashboard starts, then every 30 minutes. Runtime config and lifecycle start or restart also queue
a background check: it waits for the Gateway and then, for up to 10 minutes, for
the job that queued it to release the agent. The pass returns to busy or
unready agents after the others, with the same wait. It selects the exact
OpenClaw agent IDs, including `main`, and respects plugin disable and deny
settings and operator-owned `agent-guidance` entries. Agents without a usable
plugin keep the hook. A config that uses `$include` at the top level or inside `hooks`,
`plugins` or `agents` is left alone: the saved file does not show the included values,
but a config patch writes through to the included file and could replace an operator's entry.

These commands run inside the agent's memory limit, and the Gateway grows while it
loads the plugin: a first handoff peaked near 660 MB on an agent limited to 2 GiB.
It therefore needs 768 MB free (file cache counts as free), and a later reload or
hook repair 512 MB. A new agent ID changes the plugin entry and needs the 768 MB again. With less, the check changes nothing, logs a warning and tries
again at the next pass, so it does not push the Gateway into an out-of-memory kill. Agents without a limit are not
affected.

Rev4a reloads the plugin before removing every `.rev4a/` path from the hook and
preserves other hook paths, as well as the operator's own on/off choice, unless the
dashboard or the container restarted in the middle of a handoff. Edit, Recreate and
Update switch the hook on when neither carrier is configured. Files listed under the hook's
`patterns` or `files` are copied to `paths`, which hides those keys in OpenClaw. The plugin reads the file at registration. A successful reload
records the file hash and PID 1 start in `/root/.rev4a/rules-delivery.json`.
Unchanged rules on the same container start need no reload. Without a marker of this
start, a container that started after the file changed counts as loaded. A failed reload
restores the hook before removing Rev4a's plugin entry. A failure after the
reload keeps the plugin, because a timed-out hook removal can still land. An
interrupted handoff can leave both carriers active until the next pass. After
three failures with the same rules text, the agent stays on the hook until the
text changes or the dashboard restarts. A container restart does not reset the
count, because the failure may have caused it.

All shared volumes are defined in `lib/agent-setup.ts` — a single source
of truth used by both create and recreate API routes.

### Shared Repositories (`/docker/shared-repos`)
```
/docker/shared-repos/
  rev4a/     # the Rev4a repo
  projects/    # project repos for agents to work on
```
**Permissions:** rw for Rev4a and agents that need to write code.

---

## 7. Networking

All containers on the same Docker bridge network:

```yaml
networks:
  rev4a-net:
    driver: bridge
    ipam:
      config:
        - subnet: 172.28.0.0/16
```

**Communication:**
- Agent → Rev4a Gateway: `http://rev4a-control:3721`
- Agent → Rev4a Dashboard: `http://rev4a-control:3720`
- Rev4a → Agent (healthcheck): `http://agent-{id}:3000`
- Browser → Agent Control UI: the container's published host port, `http://<host>:<port>`. Rev4a sets no reverse-proxy labels

---

### Caddy Domain mode (1.30.0)

The operator Caddyfile imports `REV4A_CADDY_FILE`. Rev4a synchronizes only the generated import, so a Debian Caddy service reload
from its main file retains all routes. The root setup command is the one operation that edits `REV4A_CADDY_MAIN`.
Setup and its dry run adapt the current main Caddyfile before taking the directory lock or editing setup files. If adaptation
fails because a literal managed import is missing, setup removes the line using Caddy's whitespace rules and adapts
the resulting text over standard input from the main file's directory. If only whitespace remains, setup uses
the default admin address rules without adapting again. For Caddy versions that require a file,
setup adapts a private temporary copy alongside the main
file and removes it before probing. Adaptation output is capped at 64 MiB. Other adaptation failures block setup.
A fresh apt install precedes the check.
Setup checks the adapted admin listen address, then the process's `CADDY_ADMIN` if omitted, then `localhost:2019` if
the variable is unset. An empty override requires an explicit address or an unset variable. The probe requires a local
TCP address with a single port or a Unix socket, and a successful `GET /config/admin` response with a JSON object or `null`,
at most 1 MiB, within two seconds. For Caddy's traversal error on an empty config, the probe checks for a `null` root
at `GET /config/` within the same deadline. Setup refuses a scoped IPv6 address because Caddy cannot reliably reload through it.
Under the lock, setup adapts the current Caddyfile with its imports and probes again. It then plans from fresh reads of
the Caddyfile and `.env`. Setup refuses if the main Caddyfile text changed during the check, before writing the backup,
main Caddyfile or managed import.
Setup then backs up the original, adopts the dashboard site as comments, and installs the global on-demand TLS permission callback.
It validates the result and verifies the import before writing `.env` and reloading Caddy. Setup passes the verified
endpoint to `caddy reload --address` for both the initial reload and a rollback reload. A Domain settings change
forces a reload even when both Caddyfiles already match.
Domain settings are managed on the host. Domain setup and Caddy sync require `flock` from util-linux. Setup and Config share a lock
for `.env` edits on Linux. Config can save with a warning if `flock` is missing. When setup rolls back its environment changes,
it restores the original file and permissions, or removes a file that setup created, if the file still matches what setup wrote.
After a concurrent edit it restores only the settings that still have their setup values, or names the keys to edit by hand if
the merge fails. If the main Caddyfile was edited after setup wrote it,
setup keeps the current file and reports the edit.

The generated import contains a dashboard site and a wildcard site with explicit host matchers and a final 404.
On Caddy 2.7 and later, Rev4a adds `stream_close_delay 5m` to each agent and dev-port proxy so a reload does not
wait for a stalled WebSocket client to accept a close frame. Existing streams can stay open for five minutes after reload.
Older or unrecognized Caddy versions keep the previous syntax. When Caddy was found but the version probe that
picks the syntax fails, the current file keeps its choice. The dashboard proxy stays on one line so older Rev4a
versions can still read its port after rollback; the dashboard terminal WebSocket is not covered by this delay. The first sync
after updating rewrites the generated file once, and that reload may still hit the old issue because it unloads handlers
that do not yet have the delay.
On-demand TLS issues a certificate only when Caddy needs it for a named route. Eager certificates would exceed the
Let’s Encrypt limit of 50 new certificates per registered domain per week with 13 agents publishing ten names each.
Caddy asks the dashboard over IPv4 loopback. The API requires a loopback socket peer, a loopback resolved client address, and
the local callback Host. The HTTP server overwrites both internal address headers. The callback checks the last committed
generated file and confirms that the container is running and still owns the active Docker binding. Unknown hosts and unmapped ports get 404.

The sync inspects running and stopped containers. The name table allocates collision suffixes by parsed Docker creation time
and breaks ties by container ID. Control UI names ending in a dev-port suffix receive an `-agent` suffix before numbering.
Control UI and dev-port names share a namespace. The import records assignments by container name and adds the stable Docker
`AGENT_ID` label as a comment. A container-name match must also match the stored ID when present. Recreate can recover the
hostname by ID when a legacy container is renamed, even if another agent has taken the former Docker name. The first sync
adds IDs to assignments for containers it sees. Delete reserves retired labels.
Routes require a running, unpaused container with an active host TCP mapping reachable at 127.0.0.1.
After a successful sync, requests for stopped or paused agents fall through to the wildcard 404 handler.
Each Control UI handle serves its own `/manifest.webmanifest` as `application/manifest+json` with `Cache-Control: no-cache`.
The manifest uses the agent's display name (falling back to the assigned host label), an app ID derived from the label,
and relative OpenClaw icon URLs. It applies to the versioned manifest link in OpenClaw's HTML because Caddy matches the
path independently of the query. Other Control UI paths and all dev-port paths go to their respective upstreams.
The Caddy sync at startup adds the manifest to existing managed imports through the same validation and reload path.
The dashboard reads name assignments and routes from the last applied managed file via `lib/domain-urls.ts`.
Agent-list URLs and the Ports section use one file read per response. Both use `agentHostPort`, the
same active IPv4-loopback-compatible binding selector used by the certificate callback, to check the
managed upstream port. The authenticated Open route repeats the check against a fresh Docker inspect
before issuing a link. A missing, pending or mismatched route in Domain mode returns 503 and requests a
Caddy sync in the background. Outside Domain mode, Open uses the host-port flow. Explicit tunnel
requests use the tunnel flow in both modes.
`lib/agent-devices.ts` rewrites the one-time link to HTTPS and the fragment's Gateway URL to WSS, on
the same public host with the default TLS port. It preserves the path and query. Older agents and CLI
outputs with unsupported URL schemes use the token fallback on the same HTTPS origin.
The Ports endpoint samples Linux's IPv4 and available IPv6 TCP tables with one bounded `docker exec` per
request on a running container. A failed listener read yields unknown status. The sample is independent of
Caddy routing and is refreshed on panel open, on changes to the agent's running state or port bindings, and on Refresh.
Dev handles require Basic authentication by default. The generated import contains only the bcrypt hash.
The password is stored in the data directory with mode 0600. Sync reads or generates a credential only when a
protected dev route exists. It rotates an invalid credential or one with an incorrect mode and logs the repair
without credential content.

`domain-public-ports.json` in the Rev4a data directory records exceptions as
`{ "version": 1, "public": { "<agentId>": [3001, 3005] } }`. It is written atomically with mode 0600
under the managed Caddyfile directory lock. Missing, unreadable or malformed settings default to protected
ports. Rev4a checks the file type and mode before reading it. Non-regular files and files writable by the group
or others are ignored with a permissions warning. Both opening and closing ports return an error until the file
is fixed or moved away. An otherwise valid file retains valid port entries when
individual port values are invalid. Keys are stable Docker `AGENT_ID` values and values are TCP container ports 3001–3009, so the preference
survives container replacement, rename, host-port edits, stop and start, and restore. Sync keeps preferences for
temporarily absent agents. Agent deletion waits up to five seconds for preference cleanup. Cleanup can finish in the background.
Create does not clear entries: new agent IDs are random (`agent_<8 hex>`). A container started outside Create
with the ID of a deleted agent whose cleanup failed would inherit its public ports (card SEC-43).
Public dev handles omit `basic_auth`. Every dev handle strips `Authorization` before proxying so cached
credentials stay out of agent requests. Every agent handle still strips `X-Forwarded-*`.
The Ports endpoint reads dev auth from the applied managed block and reports the saved preference separately.
After saving a change and syncing, PATCH checks the confirmed route's auth and retries once when a successful
sync cannot confirm the change. A close also retries once on a sync failure. It keeps sign-in saved if the retry
fails, and the panel offers **Retry sign-in** on a running agent while the live route is not confirmed as
Basic auth (public, or unknown when Caddy could not confirm its rollback). A failed open answers a fixed
message ("Could not make this port public: Caddy could not apply the change. Sign-in stays on."), or says the
port may be public when the sync that reapplies sign-in fails too; Caddy's own output goes to the server log only.
A close is saved without asking Docker for the agent, so it is recorded while Docker is unreachable.

Remote access reads Domain status from the running and saved settings, the local Caddy
configuration, and host interfaces. The Caddy binary check runs only `caddy version`.
The status check requires both managed site blocks and reports outdated Caddy callbacks separately
from changes to saved Rev4a settings. Authenticated DNS checks query the system resolver with a
fresh name under the wildcard and a five-second deadline. One lookup runs per process at a time.
Requests for the same hostname share the in-flight lookup and its result for ten seconds. The authenticated credential read returns only the
username and password from the protected file. It never invokes sync. Setup stays in the root CLI.

The dashboard requests a Caddy sync in the background on startup. Create, start, stop, restart, Recreate, Update (including rollback),
Edit, Restore and Delete also request it. Delete waits up to 20 seconds for sync after removing the container. The daemon repeats sync every five minutes to detect
changes made outside the dashboard. The processes share an advisory lock on the generated file’s directory.
After binding its listeners, the dashboard checks the Caddy admin API in the background when Domain mode is set and the
dashboard uses local listening. If the check fails, it logs one warning per startup with recovery instructions. This check is read-only.
The dev-port sign-in endpoint releases this lock after saving the preference, then invokes sync. A failed open
restores sign-in under the lock and requests another sync to reconcile any public route the daemon applied in the
meantime. While sync is paused, Caddy's configuration stays as it is. A paused open restores the saved sign-in
requirement, and a paused close keeps it saved. Both warn that the port can stay public until Rev4a restarts.
Changed content is renamed atomically into place and validated through the main Caddyfile. Sync checks for an explicit or matching
glob import and saves any new dev-port credential before reloading. When a reload fails, sync restores the previous managed
content and setup also restores the main Caddyfile before attempting one rollback reload. A confirmed rollback clears any
earlier reload marker from the restored file. If rollback is unconfirmed, Rev4a logs the unknown live state and keeps the
candidate with a `# Rev4a reload unconfirmed` comment. Sync rewrites the marked file and retries the reload when the import is
in place. Setup withdraws its Domain settings from `.env` only when the verified admin endpoint refuses the connection (on every
address family the host can use; a disabled IPv6 does not count) or its Unix socket is missing. A timeout, HTTP error or invalid response can leave the candidate live. In that case setup
keeps its Domain settings and prints the manual reload command and import removal instructions.
For a settings-only reload there is no changed Caddyfile to preserve. Setup restores the previous Domain keys even if the retry fails.

In Domain mode, including first setup before the service restarts, the allocator waits up to 10 seconds for the same directory
lock before reading reservations. A sync using
a Docker snapshot from before a delete finishes publishing or rolling back its file before the allocator reads it. A missing managed file
contributes no reservations. An unreadable or non-regular file, or a lock acquisition failure, pauses allocation.
Reservations cover the dashboard upstream and agent routes in the file, including those in an unconfirmed candidate. A rebuild
can retain its own routed host port when it keeps the same TCP container port. It can match ownership by agent ID during a
legacy Docker rename. A range edit that would move a routed host port to another container port is
refused while the old route exists. The allocator releases the lock before Docker publishes. A create can still race with
a sync over a port if its `docker run` lands between its allocation read and the next sync.

If setup changes the domain, dashboard port or
callback URL, the older process pauses synchronization until restart. An unset domain disables all sync work.

## 8. Daemon & Data Pipeline

The Rev4a daemon (`daemon.js`) is a standalone Node.js process that bridges the OpenClaw runtime and the SQLite database. It is not part of the Next.js server.

### Responsibilities

1. Read every running agent's sessions from its own container (`sessions.list` through the Gateway CLI, plus `cron runs`), every 30 s while something runs and at most once a minute otherwise
2. Keep them in `events.db` table `agent_sessions`, keyed by `(container, session_key)`
3. Emit `session_started` / `subagent_spawned` / `session_ended` / `session_failed` / `session_aborted` events into the `events` table (`session_id` = the session key, `data.container` = the container)
4. Sample the host machine (CPU, RAM, swap, storage) every 30 s into `metrics.db`, on a
   timer of its own
5. Sample what each container consumes every 60 s and read the disk Docker holds on an adaptive
   schedule (10–60 min after each completed reading). Store both in `metrics.db`.
   See [Container Consumption](#container-consumption).
6. Detect anomalies (CPU > 85%, RAM > 90%, a disk at 90%) and record them as events
7. Read what each running agent spent, as its own OpenClaw priced it, every 5 min into
   `costs.db`, and each vendor's balance or usage every hour (see [Agent Costs](#agent-costs));
   prune `proxy_usage_hourly` (the proxy's per-agent meter) of rows older than 400 days
8. Manage DB lifecycle (WAL mode; events.db checkpointed after each pass that changed something)

### Agent sessions (lineage collector)

The host `openclaw` is not read any more: a Mac's own OpenClaw no longer feeds the Lineage
page, only the agents (containers) do. Per running agent, one at a time and never two passes
at once, the daemon calls `sessions.list` with `limit: 1000` and `archived: all` through the
agent's Gateway CLI, with the token read inside the container. A listing that fits in one page
takes one CLI call per pass. The daemon follows `nextOffset` when the Gateway returns more pages,
including when it caps the page size. If the listing with limit 1000 throws, the daemon
retries from the first page with `limit: 200` and logs one line without the error text, once
until a 1000-row listing works again. After the second successful retry in a row, that container
stays on 200-row pages for six hours, counted from that retry, before the daemon tries 1000 again;
a single failure (a passing timeout) does not pin it.
Only the `main` OpenClaw agent's sessions are kept. A call costs 5-12 s (a CLI start-up), so an
agent is read every 30 s while one of its sessions runs and every 60 s when idle. Listings that
still fail use the usual backoff, doubling up to 10 min, and log when the failure reason changes.
Cron runs are not in `sessions.list`: for each cron job whose row moved, `cron runs` is read
(at most 5 jobs per pass, 5 min apart) and stored as kind `cron_run`.

Transitions are computed against the **stored** row, so a restart writes no event. A new session
writes `session_started` only when it was active in the last 10 minutes (an older one was
found, not seen starting). A failed, timed-out or garbled answer changes nothing; an empty list
is believed only with `totalCount: 0`. A stopped container keeps its rows with `gone_at`;
rows missing from a complete listing get `gone_at` too. `agent_sessions_meta.version` is bumped
by every pass that changed something. Retention: rows idle for 30 days are deleted, cron jobs
and runs after 7 days (hourly, in batches of 5000).

The old `sessions` and `lineage` tables are dropped by the bootstrap (`lib/db-bootstrap.mjs`, LIN-6) and no longer created.
Costs per session stay in `costs.db`; `agent_sessions.cost_usd` is OpenClaw's estimate or NULL.

### System Metrics

Every 30 s (`METRICS_INTERVAL_MS`) the daemon samples the machine it runs on and writes a
`system_metrics` row plus one `system_disks` row per filesystem into `metrics.db` — its
own database next to `events.db` (schema in `docs/dev/DATABASE.md`). Machine-wide sources:

- **CPU**: busy share of all cores since the previous sample, from host ticks
  (`os.cpus()`, i.e. `/proc/stat` on Linux) — the whole machine, not Rev4a's cgroup
- **RAM / swap**: `/proc/meminfo` on Linux, used = `MemTotal − MemAvailable` (what `free`
  shows); on macOS (development) active + wired + compressed pages from `vm_stat` and
  `vm.swapusage`; elsewhere `os.totalmem()` / `os.freemem()` and no swap
- **Storage**: `fs.statfsSync()` on `/`, Docker's data root (`docker info`, asked once and
  retried every 10 min while Docker is down) and Rev4a's data directory, each device once;
  a path that cannot be read (Docker Desktop's root inside its VM) is skipped
- **Load**: `os.loadavg()` 1 / 5 / 15 min

The first sample comes about 5 s after start (the CPU figure needs a delta from the baseline
taken at load), then one every 30 s. Samples older than 30 days are pruned at every sample.
`metrics.db` is opened in a try: if it cannot be (corrupt, unwritable), sampling is off —
`[METRICS] disabled` in the log — and the session collector keeps running. The API side reads
it through `lib/metrics-db.ts` (read-only, `null` when there is nothing to read);
`GET /api/metrics` serves the System page (`/system`) and the dashboard's Machine card.

### Container Consumption

The System page says *that* the machine is busy; this says *who*. On a timer of its own the
daemon reads every running container from the Docker Engine API — `GET /containers/{id}/stats?stream=false&one-shot=true`,
10–20 ms a container, where `docker stats --no-stream` waits a second each and returns formatted
strings — and writes `container_metrics` into `metrics.db` (schema in `docs/dev/DATABASE.md`):

- **CPU** from the cumulative CPU time (ns): the difference between two samples over the
  elapsed time, in cores; the first sample after a start only primes the counters. A counter
  that goes backwards (the container restarted) gives no figure for that sample, never a spike.
- **Memory** is the working set — usage minus the inactive page cache (`inactive_file` on
  cgroup v2, `total_inactive_file` on v1), what `docker stats` shows.
- **Processes, network and block I/O** as gauges and per-second rates. A container that stops
  leaves a gap; one that is gone takes its counters with it.
- **Names:** an agent's `AGENT_NAME` (read once per container id from its inspect), else the
  container's name. Every running container is sampled — agents, and the rest as "container".
- **Docker's disk:** the daemon calls `/system/df` for build cache, images, containers and
  volumes, sequentially in that order. Socket inactivity limits are 5 min for volumes and the
  first request and 60 s for images and containers. An older engine (API < 1.42) can ignore the filter. Only
  when the first answer carries a non-empty `Images`, `Containers` or `Volumes` list does the daemon
  validate and use it as the full answer alone (Docker 23–28 send the other categories as `null` in a
  filtered answer, Docker 29 leaves them out; neither is a full answer). Each collection must be `null` or an array of plain
  objects. Volumes need a non-empty name, containers a `Names` array, and images and build cache
  a finite, non-negative `Size`. A malformed part fails the whole pass and preserves the previous
  reading. “Measured at” is the start of the pass. Orphan volumes created at or after the pass start
  (seconds precision) display an unknown size. The first pass starts 25 s after daemon startup. After a successful
  pass, the daemon waits 20 times the measuring time, bounded to 10–60 min. A failed pass
  keeps the previous reading and retries after 30 min.
- The shares need Docker's own cores and memory (`/info`, re-read every 10 min): on Docker
  Desktop those are its VM's (8 GB of a 16 GB Mac), on the VPS the machine's.

The socket path rules (env, `/var/run`, Docker Desktop's `~/.docker/run`, `docker context`) live
once, in `lib/docker-socket-path.js`, required by both the daemon and `lib/docker-socket.ts`. A
Docker that is down is recovered from by itself. Storage logs the first success, the first failure
in a streak and the recovery. During a failure streak or repeated slow readings, updates are logged
at most once every 6 h. A running cold-backup helper (name `rev4a-backup-…` with the label
`rev4a.backup.agent`, identified in `lib/backup-helper.js`) is named "Backup of <agent> (<kind>)" by the sampler
(the agent's `AGENT_NAME`, else its id; cached per container id) and stays a non-agent row; the read side lists
it only while it runs. `lib/container-metrics.ts` reads it all for `GET /api/metrics/containers`
(the System page's *Agents and containers* section, the agent panel's RESOURCES, the Containers
page). The orphan-volume route lists names and creation times with Docker's `GET /volumes` and
looks up sizes in the same latest storage reading. HTTP routes never ask Docker to measure storage.
The System page and agent panel flag sizes older than two hours.

### Agent Costs

Rev4a computes no cost. Every model in the `rev4a` provider block synced into the agents
carries its price (`cost`, from `model-pricing.json` through `priceAt()`), so each agent's
OpenClaw prices every call itself — per call, session and day, cache split out. A vendor
priced by time of day (DeepSeek off-peak) is re-synced at each change of band by
`lib/price-schedule-sync.ts`. The timer starts after the background startup provider
sync settles. Its first check can retry a partial or failed sync. OpenClaw keeps the
cost recorded at call time. Details in `docs/dev/GATEWAY.md` (Costs).

Every 5 min (first pass 20 s after start) the daemon first wakes every running agent with one
short call — OpenClaw rebuilds its transcript index in about a minute after a restart or a
price change, and woken together the agents rebuild in parallel — then asks each, one at a
time, for its figures over the last 30 UTC days — `usage.cost` and
`sessions.usage` through `docker exec … openclaw gateway call` on the agent's port 3000,
the token resolved inside the container — and rewrites that window in `costs.db` (schema
in `docs/dev/DATABASE.md`). An answer from an index OpenClaw is still rebuilding is never
stored. The readers — `GET /api/costs/usage` (the Costs page, `/costs`), `GET /api/costs` and
the SSE stream (the dashboard), the system-health cost check, and `GET /api/costs/agent` (the
agent panel) — share one read-only handle (`lib/costs-db.ts`) and one set of spend queries
(`lib/agent-costs.ts`); the vendor readings are read by `lib/cost-reconciliation.ts`.

**Subscription calls are not spend.** One rule, `isSubscriptionProvider()` in `lib/agent-costs.ts`: providers `openai` (OpenClaw's native ChatGPT/Codex route), the legacy `openai-codex`, and `claude-cli` (the Claude plan: OpenClaw stores a Claude Code turn as `anthropic` with cost 0, and the daemon relabels an `anthropic` row to `claude-cli` on the UTC days the agent's `agents.defaults.models["anthropic/*"].agentRuntime.id` was `claude-cli`; those days are kept per container in `costs.db` `agent_cost_claude_cli`, because `agent_cost_model_daily` is rewritten over the 30-day window every pass, so a label that is a function of (container, date) cannot count a call twice; an unreadable config changes nothing; a daily model row with a cost above 0 is never relabelled; sessions and cron runs have no cost guard and never feed Spent; an interval ends at the last date the rule was read on). Rev4a never gives an agent an OpenAI API key, so every `openai` row is taken for a subscription call (assumption: an operator who adds their own OpenAI key by hand would see those calls counted as subscription usage). Every spend reader leaves them out: `agent_cost_daily` has no provider, so the per container/day sums of the subscription rows of `agent_cost_model_daily` are subtracted (never below 0, and a residue under 1e-9 is 0; the split by kind input/output/cache is scaled to what remains, so it is approximate on a day that mixes providers). The most expensive sessions keep a session whose current provider is a subscription, labelled "includes ChatGPT subscription calls at API value": OpenClaw keeps one total per session and records only its current provider, so the session can mix paid proxy calls and plan calls and cannot be split. `readSubscriptionUsage()` reports them apart — tokens, calls and the API value OpenClaw priced them at — for the Costs page (`subscription` field of `GET /api/costs/usage`) and the agent panel. The proxy comparison's recorded side is therefore without them too: subscription calls never go through the proxy. One additive table (`agent_cost_claude_cli`) and the daemon's per-agent read of `openclaw.json` for the Claude label; the readers need no schema change. The unpriced counts (`missing`, the "calls without a price" warning) are not reduced: OpenClaw counts them in usage entries and the model rows in calls, so taking the subscription share out could hide an unpriced paid model; an unpriced subscription model shows there too.

After a pass, at most once an hour, the daemon also reads each vendor's own figure —
DeepSeek's balance, OpenRouter's lifetime usage (read-only calls, never billed) — and stores
it next to the agents' cumulative priced total for that vendor's models, in the same row
(`vendor_balance`). Between two rows, what the vendor billed and what the agents priced
cover the same interval: the Costs page's *Against the bill* (`lib/cost-reconciliation.ts`).
`costs.db` is opened in a try: if it cannot be, collection is off (`[COSTS] disabled`).

`costs.db` has a second writer: the dashboard's provider proxy, which adds each call it carries to
`proxy_usage_hourly` (see [AI Provider Gateway](#33-ai-provider-gateway-implemented)) and may create
that table before the daemon has run; the readers keep their read-only handle. `GET /api/costs/usage`
answers a `proxy` block with each agent's recorded figure next to the proxy's (`unknown` callers listed
but not added to Spent); the Costs page's Spent is the larger of the two per agent.

### Anomaly Detection

After each sample the daemon inserts a `system_anomaly` event into `events.db`
(`{ metric, values, threshold, message }`) and logs `[ANOMALY] <message>` when:

| Metric | Condition | Repeats |
|---|---|---|
| CPU | > 85% on two consecutive samples | at most once per 5 min |
| RAM | > 90% on two consecutive samples | at most once per 5 min |
| Disk (each filesystem) | ≥ 90% | once when it reaches it, no cooldown — again only after it drops back under, or after the daemon restarts |

The container samples (every 60 s, `collectContainerMetrics`) add two rules, evaluated by
`lib/container-anomalies.js` only after a sample was read and stored (a failed Docker read
evaluates nothing). Same event shape; the detector keeps its streaks and cooldown in memory:

| Metric | Condition | Repeats |
|---|---|---|
| `container_pids` | `pids` ≥ 1000 on 2 consecutive samples of the same container | at most once per 60 min per container |
| `container_memory` | `mem_mb` ≥ 90 % of Docker's memory (`memTotalMb`) on 5 consecutive samples | at most once per 60 min per container; no rule without a known total |
| `container_oom` | Docker's `oom` event for a container carrying `AGENT_ID` (a process was killed for lack of memory, with or without a memory limit) | at most once per container per 10 minutes, counting the kills in between; written by the OOM stream in `daemon.js`, not by the detector |

At dashboard startup `instrumentation.ts` also runs, not awaited, `repairLeanClaudeToolsAtStartup` (`lib/claude-lean-tools.ts`, FEAT-27.1): for each running agent connected to Claude, one at a time, it writes the default `tools.byProvider.anthropic.deny` list only when the key is absent (in the Next.js server because the config lock lives there; the daemon is not involved). Agents stopped during that pass get it at a later dashboard start while running, or at Claude connect; an agent start alone does not run this repair. In parallel, `repairOpenClawDefaultsAtStartup` (`lib/openclaw-defaults.ts`, FEAT-37b) covers running agents of all providers in the background, two at a time, and checks once more, ten minutes later, the agents that were busy or whose check failed (or every running agent, if Docker could not list them at first). Each new OpenClaw tool default is applied once per agent, only where absent, based on the image version label. The config lock covers the config and marker read, at most one merged patch, read-back and marker write. Stopped agents get new defaults from `applyRuntimeConfig` or their next Start/Restart (`ensureOpenClawDefaultsWhenReady`: one wait per container, shared across route bundles on `globalThis`; it stops retrying after ten minutes wall clock). Also not awaited, `repairClaudeContextCapAtStartup` (`lib/claude-context-cap.ts`, FEAT-30) writes the default Claude context cap (300k) on the same running, connected agents where no cap exists, skipping busy agents.

The daemon also repairs Claude-connected agents (BUG-22): `repairSandboxEnv` in `daemon.js` (45 s after start, then every 10 min, independent of `costs.db`) runs `lib/claude-sandbox-env.js`'s fixed `node -e` script (shared literal ES2019 source, safe under production function renaming) once per container per process in each running agent whose `openclaw.json` routes `anthropic/*` through Claude Code, merging `env.IS_SANDBOX=1` into `/root/.claude/settings.json` so manual compaction works; Connect does the same step on new connections (see GATEWAY.md, Subscription runtimes).

A fourth alert, `packages_failed`, comes from `collectPackagesStatus` in `daemon.js`, not from the detector: 60 s after start and then every 10 min it lists the running agent containers (`AGENT_ID` label) and, one at a time, runs `docker exec <container> cat /root/.rev4a/packages-status.json` (argv, 5 s timeout). The status is read with a 1 MB buffer; a "no such file" answer (an image without the recorder) is not logged, any other read failure is logged once per container. A status of `failed` or `partial` records one anomaly with the `container` field and `values` = the failed package names, once per (container, `at`) in memory; a status whose `at` is older than the daemon's start minus 24 h is skipped, so a daemon restart repeats an old failure at most once a day. Parsing is `lib/agent-packages.js`. An unreadable file (older image, stopped container) is silent apart from one log line. The same file backs `GET /api/agents/[id]/packages` and the panel's SYSTEM PACKAGES section.

A sample with a missing / non-numeric value resets that streak. A container whose stats
read failed but that Docker still lists keeps its streaks; a container that is gone is
forgotten, and a gap of more than 180 s between two samples resets the streaks. After a daemon restart the streaks start over.
The machine rules keep their 5-minute cooldown.

**Out-of-memory kills.** `State.OOMKilled` is true for about a second and is reset when the restarted container starts, so the only durable trace is Docker's `oom` event (also fired when only a child process such as Chrome is killed). The daemon keeps one long-lived `GET /events?filters={type:container,event:oom,label:AGENT_ID}` stream open on the Docker socket (no `until`; newline-delimited JSON, split across chunk boundaries by `createLineSplitter` in `lib/agent-memory-limit.js`). A live stream applies the filters on the Docker side, so it does not depend on Docker's replay buffer: Docker keeps only the last 256 events of every type for `since`/`until` replays, and Rev4a's own `docker exec` polling fills most of it, which is why a periodic replay could lose an `oom` event. When the stream ends or fails, the daemon reconnects with a backoff (1 s, 2 s, 5 s, 10 s, 30 s, then 60 s) and `since=<time of the last event seen, or of the disconnect>` so a short gap is replayed best-effort (duplicates are ignored); the disconnect is logged once per outage, not per retry. The first connection after a start has no `since`: no history is replayed. The stream is closed in both shutdown handlers and never blocks or stops the metrics pass. For each event the container's limit is read at event time (inspect by `Actor.ID`, 5 s timeout). `createOomTracker` limits alerts to one per container per 10 minutes: kills inside the cooldown are counted and the next alert says "N kills in the last M minutes"; a failed write stays pending and is retried on the next event or within a minute. Each alert is a `container_oom` anomaly whose data carries an extra `container` field (and `kills`) and `values: [limit in MB or null]`; the message says "no memory limit set" when the container had none (a host can OOM-kill an unlimited container).

The spend and loop alarms (`lib/spend-alerts.js`, FEAT-15) are `system_anomaly` events too (metrics `spend.*`, with `agent`, `container` and `scope` in the data), written by the daemon right after each costs pass and sent to Telegram through `lib/alerts-send.js` when configured.

No feature consumes `system_anomaly` events yet except Recent alerts on the System page;
otherwise they only pass through the generic event feeds.

### Events Retention

On its own timer (first pass 10 s after start, then every 6 hours) the daemon deletes events
older than 30 days from `events.db` (`lib/events-retention.js`), in batches of at most 5 000
rows, at most 100 000 rows per pass; when a pass hits that limit, the next one runs after
60 s instead of 6 hours. It does not depend on OpenClaw being installed or on `metrics.db` opening, so it runs on
every host. The 7-day cron-session retention in the poll is separate.

### DB Safety

- WAL mode + `PRAGMA synchronous = NORMAL` for concurrent read safety
- `PRAGMA wal_checkpoint(PASSIVE)` runs after each poll cycle, `FULL` every 10 cycles
- On `uncaughtException` the daemon logs but does NOT exit — relies on systemd Restart=always for recovery

### Migrations

Schema steps live in `lib/db-bootstrap.mjs` and are idempotent; since LIN-6 it also drops the old `sessions` and `lineage` tables. See `docs/dev/DATABASE.md`.

---

## 9. Migration Plan

### Phase 0 — Preparation (✅ Done)
- [x] Architecture document exists
- [x] Rev4a code is in the workspace
- [x] Git repository on `github.com/Flame0510/rev4a.git`
- [x] VPS-specific changes merged into `main` branch

### Phase 1 — Container separation
- [x] `openclaw-atlas` running as standalone container
- [ ] Create `openclaw-agent-base` Docker image and push to registry
- [ ] Define shared volume structure
- [ ] Test cross-container communication

### Phase 2 — Provider Gateway
- [x] Implement proxy API on Rev4a (`/api/provider/v1/`)
- [x] Gateway Page (`/gateway`) for provider key management
- [x] Agent model configuration in the agent detail panel
- [x] Provider sync to agent containers (`PUT /api/gateway/provider`)
- [x] Auth via rev4a token in `data/provider-keys.json`
- [ ] Rate limiting per agent
- [ ] Transparent provider switching (change keys in one place)

### Phase 3 — Full agent extraction
- [ ] Move Prometheus to its own container
- [ ] Move Argus to its own container
- [ ] Rev4a becomes pure orchestrator (no agent sessions)

### Phase 4 — Alternative runtimes
- [ ] Test Hermes in a dedicated container
- [ ] Test OpenCode in a dedicated container
- [ ] Unified dashboard for all runtime types

### Phase 5 — Automation
- [ ] `rev4a agents spawn` CLI command
- [ ] Auto-scaling? (spawn more agents under load)
- [ ] Automated vault + config backups

---

## 10. Open Questions

1. **Provider Gateway: custom proxy or existing product?**
   - Option A: Homemade proxy (Node.js, lightweight, integrated in Rev4a)
   - Option B: LiteLLM / Portkey (more features, heavier)
   - Recommendation: start with homemade (A) — Rev4a is already Node.js

2. **Memory: centralized or distributed?**
   - Centralized: simpler, single DB, single point of contention
   - Distributed: per-agent memory, Rev4a indexes centrally — more resilient
   - Recommendation: distributed with central index

3. **External access to agents** — each agent's Control UI is published on a host port.
   [Domain mode](#caddy-domain-mode-1300) manages HTTPS hostnames through Caddy. Operators can
   also configure their own proxy to the published ports.

4. **Hermes and other frameworks: dashboard integration?**
   - Hermes has its own session format
   - Rev4a daemon should have "adapters" for different runtimes
   - Or Hermes exposes an API compatible with OpenClaw format

5. **Resource calc: enough for 3-4 agent containers?**
   - Estimate: 1 Rev4a (~500 MB) + 3 agents (~2 GB each) = 6.5 GB RAM
   - CPU: with limits, 3-4 agents should run fine
   - Monitor: if saturated, consider VPS upgrade

---

## 11. Container Terminal

Rev4a provides a real, interactive terminal (xterm.js in the browser, a PTY via
`node-pty` on the host) for any running container. Details in
[docs/CONTAINER-TERMINAL.md](CONTAINER-TERMINAL.md).

| Process | Port | Role |
|---|---|---|
| `server.js` | 3740 | Next.js (pages, API) plus the WebSocket upgrade on `/api/terminal-ws` |
| `terminal-ws-server.js` | 3741 (127.0.0.1) | The PTYs and their sessions |

Both are started by `rev4a serve`. The browser opens the terminal on the dashboard's own
port, so no reverse proxy is needed. `server.js` checks the session cookie, the Origin and
the container name, then forwards the handshake with a per-boot secret the terminal server
requires; the terminal server is a process of its own so heavy shell output never stalls
the dashboard. A shell survives a dropped connection for 2 minutes and is resumed by the
same session id.

### Slow request and event-loop logging

`server.js` logs API requests that take at least `REV4A_SLOW_REQUEST_MS` (default 1000 ms)
when the response closes. The dashboard normalizes the URL path and decodes each segment
to match a fixed route pattern. Warnings include the method, route pattern, status,
elapsed time and whether the client disconnected early. Unmatched paths use `/api/(unknown)`.
The dashboard skips `/api/stream`, `/api/provider/v1/*` and responses served as
`text/event-stream`. All listeners share a limit of 20 request warnings in a rolling
60-second window. Once capacity returns, the next request warning or periodic check reports
the suppressed count, at most once per minute. A process-wide monitor samples event-loop
delay at 20 ms resolution and logs the maximum and p99 every 10 seconds when the
maximum reaches `REV4A_EVENT_LOOP_WARN_MS` (default 200 ms). Thresholds take effect on
restart and accept decimal digits after trimming whitespace. Invalid or non-finite values
use the defaults. Set either threshold to `0` to disable its warnings.

### Login throttle

`POST /api/auth/login` is rate limited per client address (`lib/login-throttle.js`, one instance per server process,
`app/api/auth/login/route.ts`). 5 failures in a 1-hour window are free; from the 6th the address is locked for 30 s,
doubling with each failure, capped at 15 minutes. The lock level is the most failures the address has had in a window
since it last went a whole hour without one, so an attacker retrying at every unlock stays at the 15-minute cap (about 4
attempts an hour) instead of sliding back as old failures leave the window. A locked address gets `429` with
`Retry-After` and its password is not checked. A success clears the address. The map holds at most 10 000 addresses;
when full it evicts the least recently active address **without a running lock**, and only if all are locked the one whose
lock ends soonest. Expired entries are dropped lazily, with no timers. The counters are in memory only: a restart resets them.

The key is computed in `server.js` (`lib/client-address.js`, `clientAddress()`) for every HTTP request and handed to the
route in the internal header `x-rev4a-client-ip`; `server.js` first deletes any such header sent by the client. It is the
socket peer (`::ffff:1.2.3.4` normalised to `1.2.3.4`); an IPv6 key is reduced to its **/64** (`2001:db8:1:2::/64`) by
`throttleKey()`, which `clientAddress()` applies to its result. The **rightmost** `X-Forwarded-For` entry (the one a
proxy appended) replaces the peer **only** when the peer is listed in `REV4A_TRUSTED_PROXIES`; a malformed entry falls back
to the peer. With the variable unset no peer is trusted, loopback included: agent containers and LAN clients (private
addresses), and on Docker Desktop even containers (they reach `host.docker.internal` from 127.0.0.1), would otherwise
pick a fresh key with every request.

`REV4A_TRUSTED_PROXIES` is a comma-separated list of IPs or CIDRs (IPv4 and IPv6, e.g. `192.0.2.10`), parsed once at
start-up by `parseTrustedProxies()`; invalid entries are ignored with one warning, and a very wide entry (`0.0.0.0/0`,
`::/0`, shorter than /8 or /16) is accepted but logged as a warning. A proxy on the same host is listed as
`127.0.0.1,::1`; that trusts every local process, and on Docker Desktop (macOS/Windows) also the agent containers, so
there prefer a proxy with its own distinct address, or accept the risk. When the proxy runs in Docker, list the proxy's
own address and PIN it (a static `--ip` / `ipv4_address` on a network dedicated to the proxy and Rev4a). Do not put the
proxy on `rev4a-network` with the agents: Docker assigns container addresses dynamically, so after a restart an agent can
take the proxy's old address and be trusted. Listing a whole agent network lets any agent pick its own key.

Failure mode: a proxy that is not listed, or a listed proxy that sends no `X-Forwarded-For`, puts every visitor under one
key (the proxy's address, `127.0.0.1`, or `::/64` for a proxy over `::1`). While an attacker sharing the owner's key
keeps trying, the owner stays locked out; after the attacker stops, one owner typo within the hour still costs up to 15
minutes (the peak rule). To recover at once, restart Rev4a (`sudo systemctl restart rev4a` on a systemd install, or
restart `rev4a serve`). Under `next dev` there is no header and the key is `unknown`. Out of scope: Bearer-token API
calls, the terminal WebSocket, persisted counters.

## 12. Technology Stack

| Layer | Technology | Notes |
|---|---|---|
| Orchestrator | Docker / Docker Compose | Already in use |
| Dashboard | Next.js 16 + React 19 | Current Rev4a, served by `server.js` (Next's programmatic API) |
| Container terminal | xterm.js 6 (browser) + node-pty + `ws` | `docker exec` PTYs, sessions resumable for 2 minutes — `docs/CONTAINER-TERMINAL.md` |
| Provider Gateway | Express/Fastify (Node.js) | To implement in Rev4a |
| Database | SQLite (WAL mode) | Current `events.db`, may need to scale |
| Memory | Per-agent SQLite + central index | New |
| Config | Generated YAML/JSON | New |
| Credential stores | SQLite + JSON | credentials.db encrypts Cloudflare grants and stores other service secrets as raw JSON. provider-keys.json stores model provider API keys unencrypted |
| Reverse proxy | Optional, operator's choice | Rev4a sets no reverse-proxy labels on agent containers |
| Monitoring | Rev4a daemon (extended) | Evolution of current daemon |
| Version control | Git + GitHub | `github.com/Flame0510/rev4a.git` |

### Manual restore resolution

`agent_restores.helper_name` and `source_directory` are additive nullable audit fields. The helper
is created before starting extraction, with agent/job labels and a unique name. Removal is followed
by an independent Docker inspect (only 404 proves absence). Unknown cleanup keeps status
`unresolved`, `finished_at = NULL` and the lifecycle reservation; the pinned source stays.
Startup only marks active restores for review; an interrupted extraction becomes `unresolved`.
There is no startup or periodic Docker cleanup scan, and historical rows remain unchanged.
Agents > Backups > **Resolve restore** requires explicit confirmation, then removes only helpers
labelled with that agent and restore row ID and independently confirms absence. It excludes the
agent container and cold-backup helpers, works if the agent container is absent, and releases the
reservation if no labelled helper remains. Successful resolution records `interrupted` with phase
`manually_resolved`; Docker failures or unconfirmed removal retain `unresolved` for explicit retry.
Resolution never re-extracts, restarts the agent or proves data integrity. The operator must review
the current volume and recovery backup before continuing.
