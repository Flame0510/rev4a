# Rev4a — Database Reference

> **Last updated:** 2026-12-11

Rev4a keeps four SQLite files in WAL mode, by default all in the data directory's `data/`:
`events.db` (events and the agents' sessions, below), `metrics.db` (machine and container metrics, see
[Metrics Database](#metrics-database-metricsdb)), `costs.db` (what the agents spent, see
[Costs Database](#costs-database-costsdb)) and `credentials.db` (see
[Credentials Database](#credentials-database-credentialsdb)).

## Location

| Environment | Path |
|---|---|
| Default | `~/.config/rev4a/data/events.db` (`$REV4A_DATA_DIR/data/events.db`) |
| Custom | Set `REV4A_DB` env var |

## WAL Mode

```sql
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
```

- The daemon writes events and sessions. Next.js routes use read-only connections for those reads
  and writable connections for their own tables, including subscription usage samples.
- `events.db`: `PRAGMA wal_checkpoint(PASSIVE)` after each daemon poll cycle, `FULL` every 10
- `metrics.db`, `costs.db`: SQLite's automatic checkpoint (every 1000 pages) — no explicit one
- WAL files (`*.db-shm`, `*.db-wal`) — do not delete while the daemon is running

## Tables

### `subscription_usage_samples` — subscription quota history

The Next.js usage route opens `events.db` through `lib/subscription-usage-samples.ts`. On open it
creates this table and its indexes if needed.

| Column | Type | Value |
|---|---|---|
| `provider` | `TEXT NOT NULL` | Subscription provider ID |
| `account` | `TEXT NOT NULL` | SHA-256 hex of the lowercased account email |
| `label` | `TEXT NOT NULL` | Recognized five-hour or weekly window label |
| `reset_at` | `INTEGER` | Window reset in Unix milliseconds, or null |
| `used_percent` | `REAL NOT NULL` | Percentage of the window used |
| `ts` | `INTEGER NOT NULL` | Observation time in Unix milliseconds |

The `(provider, account, label, ts)` index serves per-window lookups. A separate `ts` index serves
retention. Fresh usage observations insert at most one sample per provider, verified account and
label every five minutes. The provider percentage must be finite. A ChatGPT reading whose email
was inferred from the source agent is excluded. Labels must match
`^(5h|5 hours|week|weekly|week · [A-Za-z0-9 .()+-]{1,40})$` case-insensitively. The next write
prunes rows older than eight days, including older labels that no longer qualify. Failed provider
reads and cache hits write no samples. The table and its diagnostic log omit raw emails. A SQLite read
or write error falls back to linear pace. History retries after a minute and logs the SQLite failure
once per process. A history read that succeeds during a WAL write can still supply the recent rate.

### `events` — lifecycle events

```sql
CREATE TABLE events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  ts         INTEGER NOT NULL,   -- Unix ms
  session_id TEXT    NOT NULL,
  type       TEXT    NOT NULL,   -- see below
  data       TEXT                -- JSON payload
);

CREATE INDEX idx_events_session ON events(session_id, ts);
```

Types written today: `session_started`, `subagent_spawned`, `session_ended`, `session_failed`, `session_aborted` (the daemon's session collector; `data` carries the `container`). Older installs also hold `spawn`, `complete`, `fail`, `spawn_timeout` from the previous host poll, which age out by the 30-day rule below.
`system_anomaly` (the daemon's machine and container metrics, session `system`), `agent_created` and
`agent_deleted` (the create and delete routes, session `system:agents`).

**Retention:** two rules. The session collector deletes the cron-session events it wrote (`session_*`, `subagent_spawned`) older than 7 days; events of the older format are left to the 30-day rule. On
its own timer the daemon deletes every event older than 30 days, whatever its type or session
(`lib/events-retention.js`, `pruneEvents`): first pass about 10 s after start, then every 6
hours, in batches of at most 5 000 rows, so other writers (in WAL mode readers are never blocked) wait only for one batch. A pass deletes at
most 100 000 rows; when it hits that limit, the next pass runs after 60 s instead of 6 h, until
the backlog is gone. A row exactly at the cutoff stays. This timer needs only `events.db`, so it runs on hosts with no OpenClaw and
when `metrics.db` failed to open. On a development machine with a nearly full disk,
`system_anomaly` reached ~4 000 rows in a month.

### `agent_sessions` — the agents' sessions, per container

Written by the daemon only (`lib/agent-sessions.js`, created by the daemon and by `initializeRev4aDb`,
`CREATE TABLE … IF NOT EXISTS`). Primary key `(container, session_key)`, so two agents both have
`agent:main:main`. `container` is the value `costs.db` uses.

```sql
CREATE TABLE agent_sessions (
  container TEXT NOT NULL, session_key TEXT NOT NULL, agent_name TEXT, session_id TEXT,
  kind TEXT,          -- main|subagent|cron|cron_run|explicit|custom|direct|dashboard
  parent_key TEXT,    -- spawnedBy ?? parentSessionKey (a cron run: its job)
  parent_kind TEXT,   -- 'spawn' (real lineage) | 'cron' | 'nav' (navigation only)
  spawn_depth INTEGER, label TEXT,
  status TEXT,        -- running|done|failed|aborted|''
  last_error TEXT, model TEXT, provider TEXT,
  input_tokens INTEGER, output_tokens INTEGER, total_tokens INTEGER,
  context_tokens INTEGER,  -- the model's context window (sessions.list contextTokens); NULL when unknown; added after 1.21.2 by a guarded ADD COLUMN
  cost_usd REAL,      -- OpenClaw's estimate; NULL when unknown, never 0 for unknown
  cron_job_id TEXT,
  started_at INTEGER, updated_at INTEGER, ended_at INTEGER, archived_at INTEGER,  -- Unix ms
  last_seen_at INTEGER, gone_at INTEGER,
  PRIMARY KEY (container, session_key)
);
-- indexes (container, updated_at) and (container, parent_key)
CREATE INDEX IF NOT EXISTS idx_agent_sessions_open_activity
  ON agent_sessions(container, COALESCE(updated_at, started_at) DESC) WHERE gone_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_agent_sessions_open_seen
  ON agent_sessions(container, last_seen_at DESC) WHERE gone_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_agent_sessions_open_status_seen
  ON agent_sessions(container, status, last_seen_at) WHERE gone_at IS NULL;
CREATE TABLE agent_sessions_meta (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL);
```

`context_tokens` is what the spend alarms compare `total_tokens` with (100 %); older rows hold NULL until the collector next reads the session, and an older Rev4a ignores the column.

`agent_sessions_meta.version` is bumped by every collector pass that changed something. The
collector writes the events `session_started`, `subagent_spawned` (`data.parent_key`),
`session_ended`, `session_failed` and `session_aborted` into `events` (`session_id` = the
session key, `data.container` = the container). A session that finished and starts a new turn writes `session_started` again; a cron job's own row writes no event (its runs do). A listing is marked complete only when its distinct session keys reach the largest `totalCount` the agent reported; otherwise no row is marked gone. On start, rows of containers that are no longer running get `gone_at`. Retention: rows not returned by any listing for 30 days (`last_seen_at`), cron runs and cron job rows 7 days; a row the agent still lists is never deleted.

`/api/stream` uses the same window and cap (2,000) as `GET /api/sessions`. Connections
share a computed list for less than 5 seconds when both file identities, the collector
version and the costs signature match. The signature uses row count, maximum row ID,
unrounded cost and subscription totals, and row-ID-weighted totals to detect offsetting
changes. Delta connections refresh at the next window expiry and recheck the list at
least every 60 seconds to catch changes the signature can miss.

Connections reuse read-only events and costs handles across polls and reopen them every
60 seconds to pick up replaced files. They close the affected handle after a read failure
and both handles on disconnect. A costs failure can still yield a session list using the
prices stored in the events database.

`cost_usd` is NULL when OpenClaw did not price the session (never 0); `GET /api/sessions` fills a NULL from `costs.db` `agent_cost_sessions` by `(container, session_id)` when that row has a cost above 0. That read also returns the row's `provider`: a session whose own `provider` is NULL takes it for `uses_subscription` (the Lineage shows "subscription" instead of a cost for `openai` / `openai-codex`), and a row priced under a subscription provider never fills the cost of a session that is not a subscription session — that list price is not spend, so `cost_usd` stays NULL. A costs.db without the `provider` column (an older release) is read as before: the cost fills and `uses_subscription` follows the session's own provider. A session that mixes subscription and paid calls cannot be split by either table: the session's provider decides, and that is the documented limitation.

The daemon also writes a `system_anomaly` event (session `system`) when the machine
crosses a threshold — see [Metrics Database](#metrics-database-metricsdb). The System
page's Recent alerts reads them (`GET /api/metrics/alerts`); otherwise they only pass through
the generic event feeds.

### Agents list activity and spend

`GET /api/agents/live-summary` reads `events.db.agent_sessions` and
`costs.db.proxy_usage_hourly` with independent read-only handles. It does not need
`metrics.db` or the daemon's other cost tables. A missing file or table makes that
source unavailable.

The session rollup seeks directly to each successive container with open rows.
For each container it seeks the greatest `COALESCE(updated_at, started_at)` and
`last_seen_at`, both in Unix milliseconds. It counts only open running rows
seen within ten minutes of that container's latest observation, including the
exact cutoff. A container with only NULL observation times has zero running rows.
The three partial indexes are built once by the daemon at startup or by the
shared database bootstrap, whichever reaches the schema first
(`ensureLiveIndexes`, called by `ensureAddedColumns`). The build is best effort:
a failure (a full disk, a read-only connection) is logged once as
`[SESSIONS] could not build the Agents list indexes` and never stops the schema
setup or the session collector. Until the indexes exist, the live summary uses the
grouped query of earlier releases (`UNINDEXED_RUNNING_SESSIONS_SQL`), which needs
no index. The indexes add a few milliseconds to each collector pass on a large
store (about 2 ms per pass on 400,000 rows, measured in memory by the PERF-15 checker). After a
failed build the process retries at most every 10 minutes. The one-time build takes about half a
second to one second on 400,000 rows; `node scripts/bench-agent-live.mjs` measures the build and
the rollup before and after on a disk-backed copy of that size.

The proxy rollup uses the leading `hour` column of the primary key to sum `cost` by `agent`
from the UTC hour bucket that contains dashboard midnight. In zones with a
fractional-hour offset, activity within that starting bucket can precede midnight.
The estimates use the Rev4a price catalogue. Unpriced models and calls with no
usage data contribute zero. The list omits the `assistant` and `unknown` buckets.

### Removed dead tables

Removed on 2026-10-06: `tool_calls` and `chat_messages` were created by
`lib/db-bootstrap.mjs` but never written by any code (`GET /api/tool-calls` always returned an
empty list); `cost_override` was written only by its own API, which no page used. The two
routes are gone. New installs no longer create them. Older databases
still contain them; nothing reads them.

### `agent_upgrades` — agent updates and rollbacks

```sql
CREATE TABLE agent_upgrades (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id      TEXT NOT NULL,
  status        TEXT NOT NULL,   -- pending, backing_up, migrating, verifying, done, failed,
                                 -- interrupted, rolling_back, rolled_back, rollback_failed
  from_version  TEXT,
  to_version    TEXT NOT NULL,
  backup_file   TEXT,            -- pre-update cold backup, a file in <data>/backups
  baseline_json TEXT,            -- transcript counts, legacy cron names and versioned cron identities/ownership
  verify_json   TEXT,            -- the comparison after the update
  error         TEXT,
  started_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  finished_at   INTEGER,
  resolved_at   INTEGER,         -- added after 1.21.1 (guarded ADD COLUMN): a failed or interrupted
                                 -- update later proved fine; status is never rewritten
  resolution    TEXT,            -- why, e.g. "verified on 2026.9.9 after a slow start"
  cron_repair_json TEXT,         -- separate retirement audit; original verification is preserved
  cron_account_json TEXT,        -- best-effort account adoption result; NULL on old updates
  cron_model_repair_claim INTEGER, -- additive, nullable exclusive repair reservation
  rollback_phase TEXT,           -- pending, extracting or extracted, NULL without evidence
  rollback_helper TEXT           -- reserved Docker helper name for the attempt
);

CREATE INDEX idx_agent_upgrades_agent ON agent_upgrades(agent_id, started_at);
```

One row per update attempt (`lib/agent-update.ts`); a rollback moves the same row on to
`rolling_back`. Created by `lib/db-bootstrap.mjs`. At startup, rows still in an active
status are marked `interrupted`. The newest rows of each agent are kept (job-history retention).

`rollback_phase` and `rollback_helper` are added by guarded `ADD COLUMN` calls. Both
are NULL on existing rows. The rollback claim reserves a fresh helper name in the same
write as `rolling_back`. The initial `pending` phase means the rollback has left the
volume intact. A retry of an unfinished rollback carries forward the existing phase
until it begins extraction, since the current volume can still contain partial data
or require the previous OpenClaw version.

The worker records `extracting` before creating the helper. It records `extracted`
and clears the name after verifying successful extraction and helper removal. After
an exit that confirms the archive was missing before the wipe, it restores the prior
phase once Docker confirms the helper is gone. Other extraction failures keep
`extracting`. Recovery also removes inactive labelled helpers when it finds them,
including when the pre-update archive is gone. Removing a helper leaves the recorded
phase unchanged.

Bootstrap creates the idempotent `clear_legacy_rollback_evidence` trigger after
adding both columns. A transition into `rolling_back` that preserves both fields
clears them, covering claims from Rev4a 1.45.0 after a downgrade without changing
that release's status or timestamps.

`resolved_at` / `resolution` (and a filled `verify_json`) are written by `lib/agent-update.ts`
(`checkUpdateResolution`) only for an update that stopped before its own verification (`verify_json` NULL; a slow-start timeout written by the update itself, or an interruption during `migrating` or `verifying`; a recorded verification failure, a version mismatch or an interrupted rollback is never eligible) and only when, checked at that moment, the container runs, its Gateway is
ready, it reports `to_version` and the stored `baseline_json` verification passes. The row's `status`,
`error` and `finished_at` are not touched, so an older Rev4a reads the row as before (a failed update
that was in fact fine). The write is guarded on `status IN ('failed','interrupted')` and `resolved_at IS NULL`, so a rollback starting meanwhile cannot be stamped. Both columns are added by `addMissingColumns`, safe to run twice.

After a Restore verifies the Gateway, `lib/agent-update-state.ts` writes Restore completion
and the rollback resolution in one transaction. It sets `resolved_at` and `resolution` on
the latest update row if it is an unresolved failed or
interrupted rollback. The resolution reads “The agent was restored from a backup after
an unfinished rollback”. The update keeps its original status, error, verification and
timestamps. A subsequent Roll back clears the resolution when it claims the row.

Cron-retirement repair is a separate path, not broader slow-start eligibility. `cron_repair_json`
records a bounded ownership audit of the exact pre-update archive and current preservation checks.
Only the evaluated 2026.9.3/2026.9.9 to 2026.10.10 retirement is eligible. A name-only baseline cannot
prove ownership without the complete matching archived inventory. A successful audit sets resolution
fields while retaining the original `status`, `error`, times, `baseline_json` and `verify_json`.
Unavailable evidence remains unresolved. Guarded writes refuse a concurrent rollback, newer update
or another active lifecycle operation; repeated identical audits write nothing. The new column is
nullable and added idempotently, so an older Rev4a still reads the original failure.

### `agent_recreates` — agent recreates

```sql
CREATE TABLE agent_recreates (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id    TEXT NOT NULL,
  status      TEXT NOT NULL,   -- backing_up, recreating, done, failed, interrupted
  image       TEXT,            -- the image the container is rebuilt on
  backup_file TEXT,            -- pre-recreate cold backup, a file in <data>/backups
  error       TEXT,
  started_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  finished_at INTEGER
);

CREATE INDEX idx_agent_recreates_agent ON agent_recreates(agent_id, started_at);
-- 1.29.0, additive (ALTER TABLE ADD COLUMN, guarded):
--   was_running INTEGER  -- 1/0: container running when the job was admitted; NULL on older rows
```

One row per recreate attempt (`lib/agent-recreate.ts`), the same-version counterpart of
an update: a cold backup, the container rebuilt, the gateway waited for. It is written
so a page reload or a Rev4a restart mid-way is visible instead of lost
(`GET /api/agents/[id]/recreate`). At startup, rows still in an active status become
`interrupted` and the agent is started again once its backup helper has finished, unless `was_running` is 0
(the agent was stopped when the job began, e.g. a Start "Move and start"): then it stays stopped.
Lifecycle maintenance keeps the newest 20 rows per agent (`lib/agent-jobs-maintenance.ts`).

### `agent_restores` — agent restores

```sql
CREATE TABLE agent_restores (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id    TEXT NOT NULL,
  status      TEXT NOT NULL,   -- restoring, unresolved, done, failed, interrupted
  file        TEXT,            -- the archive being applied, a file in <data>/backups
  error       TEXT,
  started_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  finished_at INTEGER,
  preflight_json TEXT,           -- archive hash, verified source/core schemas and target identity
  recovery_file TEXT,            -- existing cold-backup filename; retained for recovery
  phase TEXT,                   -- nullable on legacy rows; never invent a trusted old phase
  helper_name TEXT,             -- unique labelled extraction container
  source_directory TEXT         -- private pinned source retained until confirmed cleanup
);

CREATE INDEX idx_agent_restores_agent ON agent_restores(agent_id, started_at);
```

One row per restore attempt (`lib/agent-restore.ts`): the volume is replaced from the
archive. Persisted for the same reason as a recreate (`GET /api/agents/[id]/restore`),
and survives a reload. Startup touches only rows still `restoring`: extraction becomes
`unresolved`, with helper identity in the error, `finished_at = NULL` and the reservation kept;
other phases become `interrupted` for review. Existing unresolved and historical rows are unchanged.
There is no Docker scan at startup and no periodic restore recovery. Manual resolution removes
only helpers selected by both restore labels. Confirmed absence records `interrupted` with phase
`manually_resolved` and a completion timestamp; a Docker error keeps the unresolved reservation.
Lifecycle maintenance retains the latest 20 rows per agent; recovery archives are protected
while a retained restore row references them.

Restore safety fields are added with guarded `ADD COLUMN`. Old rows retain their original status,
error and timestamps, with NULL safety fields. Interrupted restores require review; startup never
automatically re-extracts over newer work. Recovery files referenced by retained restore history
are excluded from automatic backup pruning; explicit archive deletion remains an operator action.

### Cron model journal per update

```sql
CREATE TABLE cron_account_adoptions_by_update (
  container TEXT NOT NULL,
  update_id INTEGER NOT NULL,
  job_id TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  original_model TEXT,          -- NULL = Default; empty/explicit strings are preserved exactly
  temporary_model TEXT NOT NULL,
  finished_at INTEGER,
  superseded_at INTEGER,       -- older unfinished intent retired by a newer Update
  PRIMARY KEY (container, update_id, job_id)
);
CREATE INDEX idx_cron_account_adoptions_by_update_pending
  ON cron_account_adoptions_by_update(container, update_id) WHERE finished_at IS NULL;
```

The table/index are created with `IF NOT EXISTS`. If an evaluation build's old
`cron_account_adoptions` table exists, its rows are copied with `INSERT OR IGNORE` into update
scope 0; the old table remains untouched. The copy and a `rev4a_schema_migrations` marker
(`name = 'cron_account_adoptions_by_update'`) commit in one transaction. Later opens check the
marker without attempting a write or scanning legacy rows, including with SQLite `query_only`.
A half-copied file without the marker receives missing records without overwriting newer records.
Scope 0 has no verified update owner and is retained for audit/manual review, not background repair.
A completed journal for one update cannot suppress adoption after rollback and a later update.
`superseded_at` is added with guarded `ADD COLUMN`. Starting an Update supersedes all earlier
unfinished journals for its agent in the same transaction that inserts the update. It also sets
`finished_at` so older readers cannot reconcile superseded intent.

`lib/cron-account-adoption-state.ts` records the original model BEFORE native account selection.
Insert-or-ignore preserves the first original within an update across ambiguous commits and
restarts. Completion requires confirmed original-model restoration. Exact recorded pins on CLI
routes can be repaired without an inference binding; a different bound account or operator model
is preserved. Recovery uses supported revision-guarded RPCs; the journal contains no credential or
native inference authority. Association requires a verified persisted binding to the intended
account after saving. Only a CLI route established by OpenClaw's runtime resolver before
mutation may report `noBindingNeeded` without a binding. An unchanged original model and
absent binding leave selection unverified; recovery retries the journaled selection with a
fresh revision, and a rejected retry stays unfinished and failed.
Startup and 60-second retries read only the latest update's unfinished scope through the partial
index and acquire its agent's exclusive lifecycle claim before reading/mutating native jobs.
`agent_upgrades.cron_model_repair_claim` is a nullable additive reservation, checked by lifecycle
insertion/reactivation transactions and the busy view. It leaves update results/timestamps intact,
is released in `finally`, and is cleared at startup because no previous worker survives restart.
Repair reservations are excluded from active update IDs and never cause a container restart.
Repair uses the shared ownership check for cold backups and in-process operations before its
transaction rechecks persisted lifecycle owners. Busy agents retry later; adoption uses the
Update's existing claim. Older Rev4a versions ignore
additive storage but cannot coordinate or finish pending repairs; finish repairs before downgrading.

### `agent_edits` — agent renames and port changes

```sql
CREATE TABLE agent_edits (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id     TEXT NOT NULL,
  status       TEXT NOT NULL,   -- rebuilding, done, failed, interrupted
  display_name TEXT,            -- the name being applied, when it was a rename
  port_range   TEXT,            -- the range being applied, when it was a port change
  memory_limit_removed INTEGER, -- 1 when the edit removed the memory limit; NULL on older rows
  was_running  INTEGER,         -- 1 or 0: was the agent on when the edit began; NULL on older rows
  error        TEXT,
  started_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  finished_at  INTEGER
);

CREATE INDEX idx_agent_edits_agent ON agent_edits(agent_id, started_at);
```

One row per edit attempt (`lib/agent-edit.ts`): the container is rebuilt with the new
name/ports, no backup involved. Persisted for the same reason as the others
(`GET /api/agents/[id]`); at startup an active row becomes `interrupted` with the
container started again, unless `was_running` is 0. Rows are never pruned.

`was_running` was added after 1.46.0 in the same guarded way. NULL reads as running, which is what the older release did.

`memory_limit_removed` was added later: `initializeRev4aDb()` adds it to an existing table with a guarded `ALTER TABLE … ADD COLUMN` (safe to run twice), and rows from before read as not removed. A previous Rev4a ignores the column and the file, so the data itself runs on it; but a rebuild by the previous Rev4a does not carry an agent's memory limit, so an agent with a limit loses it when an older version recreates, updates or edits it.

### `agent-defaults.json` — defaults for new agents

An optional file in the root of the Rev4a data directory, next to `.env`, for example `{ "memoryLimitMb": 2048, "cpuLimitCores": 1.5 }`. Each field accepts `null` for no default. These values only prefill the create wizard. Prefill treats missing or invalid values as `null`. A partial write preserves the other field. A missing file starts with empty defaults; a file that cannot be read (permissions, I/O) prevents the write; invalid JSON or an invalid saved value reads as `null` and the write repairs it. Writes use mode `0600` and replace the file by renaming a temporary file (`lib/agent-defaults.ts`).

### `settings.json` — application settings

An optional file in the root of the Rev4a data directory, next to `.env`: `{ "timezone": "Europe/Rome", "agentList": { "sort": "name", "pinned": ["agent_1234abcd"] } }`. `agentList` holds the Agents page sort mode (`name` or `status`) and the pinned agents (AGENT_ID values, at most 500); a missing or invalid key reads as name order with no pins, and each write keeps every other key. The time zone is read by every dashboard page; with no file (or no valid zone in it) the zone comes from `REV4A_TIMEZONE` when that holds a valid zone, and otherwise it is the server's own zone (saved, then `REV4A_TIMEZONE`, then the server zone). A missing, unreadable or invalid file never raises. Written through a temp file and a rename (`lib/rev4a-settings.ts`). The first read imports the zone from the old `/data/rev4a/settings.json` (where the removed Tools page kept it) when the new file does not exist yet and the old one holds a valid zone; the old file is never changed.

A successful pin request drops pins whose IDs are absent from the fresh Docker container list,
except an agent with an operation running, which keeps its pin: a Recreate, Edit or Update
replaces the container, so it is missing for a moment.
Any cleanup is saved atomically with the pin, and Rev4a logs the number of entries dropped.
The file format stays compatible with earlier releases.

## Useful Queries

```sql
-- costs.db: what the agents spent this month (UTC days), by agent
SELECT s.name, SUM(d.cost) AS spent, SUM(d.missing) AS unpriced
FROM agent_cost_daily d LEFT JOIN agent_cost_sources s USING (container)
WHERE d.date >= strftime('%Y-%m-01', 'now')
GROUP BY d.container ORDER BY spent DESC;

-- costs.db: spend by model, last 30 days
SELECT model, SUM(cost) AS spent, SUM(calls) AS calls
FROM agent_cost_model_daily WHERE date >= date('now', '-29 days')
GROUP BY provider, model ORDER BY spent DESC;

-- events.db: active sessions right now
SELECT container, session_key, label, model, status
FROM agent_sessions WHERE status = 'running' AND gone_at IS NULL;

-- Last poll time (freshness check)
SELECT datetime(MAX(ts)/1000, 'unixepoch', 'localtime') AS last_event
FROM events;

-- Sub-agent tree of one agent (real spawns only)
WITH RECURSIVE tree(session_key, parent_key, depth) AS (
  SELECT session_key, parent_key, 0 FROM agent_sessions
  WHERE container = 'rev4a-agent_1' AND session_key = 'agent:main:main'
  UNION ALL
  SELECT s.session_key, s.parent_key, t.depth + 1
  FROM agent_sessions s JOIN tree t ON s.parent_key = t.session_key
  WHERE s.container = 'rev4a-agent_1' AND s.parent_kind = 'spawn'
)
SELECT * FROM tree;
```

## Backup

```bash
# Everything Rev4a owns: the whole data directory (.env, data/, shared/)
bash scripts/backup.sh                    # -> ~/rev4a-backups/rev4a-backup-<UTC time>.tar.gz
bash scripts/restore.sh ~/rev4a-backups/rev4a-backup-<UTC time>.tar.gz

# One database only, consistent while Rev4a runs (needs the sqlite3 CLI)
sqlite3 ~/.config/rev4a/data/events.db ".backup events-$(date +%s).db"
```

`backup.sh` archives the Rev4a data directory (`$REV4A_DATA_DIR`, default
`~/.config/rev4a`) whole, so a new file there is included without changing the script.
The archive (mode 0600, directory 0700) holds every secret in plain text; keep a copy
off the machine. `backup.sh` follows top-level symlinks to existing directories,
saving their contents under the symlink's name.
Nested symlinks, symlinks to files, dangling symlinks and hard-link entries cause the
script to list the offending entries, remove the failed archive and exit 1. If tar
reports changed or unreadable files and the archive can still be listed and has no
links, the script keeps it with a warning and exits 1.

`restore.sh` refuses incoming archives with links and checks for symlinks in the current
tree before stopping `rev4a.service`. To restore a host with a linked directory, set
`REV4A_DATA_DIR` to a fresh real directory. After checking that `rev4a serve` is stopped,
the script archives the current state into `~/rev4a-backups` and checks for symbolic and
hard-link entries before swapping the data directory and resetting permissions. This
keeps leftover SQLite `-wal` files out of the restored state. If the safety archive fails,
the current data stays in place. The error says how to restart the service if restore stopped it.
The dashboard's cold backups cover agent volumes separately. Those are plain `agent-<id>-*.tar.gz` files in `<data>/backups`
(older releases: the Docker volume `rev4a-backups`, moved at startup); `backup.sh` leaves that folder out of its
archive and `restore.sh` keeps it across the swap, so copy it separately.

### Other tables

- `alert_state` — one row per alert key (`lib/alerts.ts`): whether it was sent and resolved, so
  an alert is not sent twice. The spend alarms (`lib/spend-alerts.js`, run by the daemon) use it too,
  with three kinds of key: `spend:<rule>:<scope>` (alerted / ok, the last alarm in `last_sent_at`, the
  clean-evaluation counter in `payload`), `spend-hour:<agent>:<hour>` (an hour that raised an alarm, kept
  out of the 28-day median, pruned after 30 days) and `spend-snooze:<agent>` (`payload` has `until`, in ms).
  No new table: the rows are additive and a release without them ignores them. The spend alarms read
  `agent_sessions.context_tokens` (see below) and, from `costs.db`, a bounded 29-day range of `proxy_usage_hourly` (28 days of history plus the current day).

`events.db` is Rev4a's own record — what it did to agents (the job tables, created and
deleted) and what it saw (anomalies, alerts). What agents do is read from OpenClaw: agent
spend is in `costs.db`; sessions are in `agent_sessions` (above), and the old
`sessions` and `lineage` tables are dropped at startup (see Migrations).

## Metrics Database (`metrics.db`)

Machine metrics of the host — CPU, RAM, swap, storage — kept apart from `events.db`, so
the event log holds events and the agents' session copy only, and the history can be dropped on its own.

**Location:** `data/metrics.db`, next to `events.db` (it follows `REV4A_DB`'s directory; both
the daemon and the API resolve the data directory the same way, `REV4A_DATA_DIR` included).
**Created by** the daemon when it starts (`CREATE TABLE IF NOT EXISTS`), which is also its
only writer; `GET /api/metrics` and `GET /api/system-health` read it
(`lib/metrics-db.ts`). Until the daemon has run once the file does not exist, and the
API answers with `latest: null`. If the daemon cannot open it (corrupt, unwritable), it
logs `[METRICS] disabled` and keeps polling sessions without sampling.
**Sampling:** the first sample about 5 s after the daemon starts, then every 30 s, on a timer
of its own — independent of the session collector.
**Retention:** 30 days, pruned at every sample: ~86 400 `system_metrics` rows, and one
`system_disks` row per filesystem per sample (up to ~259 200 for three).

```sql
CREATE TABLE system_metrics (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  ts            INTEGER NOT NULL,   -- Unix seconds
  cpu_percent   REAL,               -- all cores, busy share since the previous sample
  ram_used_mb   INTEGER,            -- total − available (Linux), as `free` shows it
  ram_total_mb  INTEGER,
  swap_used_mb  INTEGER,            -- NULL where there is no swap figure
  swap_total_mb INTEGER,
  load_avg_1m   REAL,
  load_avg_5m   REAL,
  load_avg_15m  REAL
);
CREATE INDEX idx_metrics_ts ON system_metrics(ts);

-- One row per filesystem per sample: `/`, Docker's data root and Rev4a's data directory,
-- each device once; roles lists which of them it is (e.g. 'root,docker,data').
CREATE TABLE system_disks (
  ts       INTEGER NOT NULL,        -- the same ts as the system_metrics row
  mount    TEXT NOT NULL,
  roles    TEXT,
  used_mb  INTEGER,                 -- blocks − free
  avail_mb INTEGER,                 -- what a normal user can still write
  total_mb INTEGER
);
CREATE INDEX idx_disks_ts ON system_disks(ts);
CREATE INDEX idx_disks_mount_ts ON system_disks(mount, ts);
```

**Anomalies** go to `events.db` as `system_anomaly` events: CPU above 85 % or RAM above
90 % on two consecutive samples (at most once per 5 minutes per metric), and a filesystem
at 90 % or more once when it reaches the threshold, with no cooldown (again only after it
has dropped back under, or once after each daemon start: the state is kept in memory).
Containers add two metrics, `container_pids` (1000 or more processes on 2 consecutive
samples) and `container_memory` (90 % of Docker's memory on 5 consecutive samples), each at
most once per 60 minutes per container; `values` holds the process count or the percentage.
A third container metric, `container_oom`, is written at most once per container per 10 minutes for Docker's `oom` events (a process was killed for lack of memory, with or without a memory limit; kills inside the cooldown are counted into the next alert, whose data also carries `kills`), with `values: [limit in MB or null]`, no threshold and an extra `container` field in the event data holding the container name. Events written before it have no `container` field.

Installs from before this database may still have a `system_metrics` table in
`events.db`: nothing reads or writes it any more, and it can be dropped.

### Container consumption (also in `metrics.db`)

What each running container uses, and the disk Docker holds, so the System page can say
*who* is using the machine. The daemon writes it from the Docker Engine API
(`lib/docker-stats.js`; where the socket is comes from `lib/docker-socket-path.js`, shared
with the dashboard's `lib/docker-socket.ts`); `lib/container-metrics.ts` reads it for
`GET /api/metrics/containers`, the agent panel and the Containers page. The tables are
created with `CREATE TABLE IF NOT EXISTS` when the daemon starts, so an update adds them;
until then the API answers `available: false`.

**Sampling:** containers every 60 s, on a timer of its own — a priming pass 6 s after the
daemon starts (it only records the gauges: a CPU figure needs two readings), the first
complete one 15 s later. The first Docker disk reading starts 25 s after daemon startup.
The next `docker_storage` pass starts after a wait of 20 times the previous pass's measuring
time, with a minimum of 10 min and a maximum of 60 min after completion. A failed pass writes
no rows and retries after 30 min. `docker_storage.ts` is the Unix timestamp in seconds at the start
of the pass. **Retention:** 30 days, pruned at every successful sample.
A stopped container has no rows, leaving a gap. Estimated size: 60 s × 10 containers × 30 days ≈ 430 000 rows ≈ 35 MB
(to be measured on the VPS; rollups to 5 min may be added if it grows).

```sql
-- One row per running container per sample. CPU in cores (CPU-seconds per second), rates in
-- bytes per second; each is NULL on the first sample after a start and when its counter went
-- backwards (the container restarted) — never a negative rate or a spike. Memory is the
-- working set: usage − inactive page cache, what `docker stats` shows.
CREATE TABLE container_metrics (
  ts INTEGER NOT NULL,            -- Unix seconds
  container TEXT NOT NULL,
  cpu_cores REAL,
  mem_mb INTEGER,
  pids INTEGER,
  net_rx_bps INTEGER, net_tx_bps INTEGER,
  blk_read_bps INTEGER, blk_write_bps INTEGER
);
CREATE INDEX idx_container_metrics_ts ON container_metrics(ts);
CREATE INDEX idx_container_metrics_c_ts ON container_metrics(container, ts);

-- Who each container is: an agent's name (AGENT_NAME), whether it is an agent, and its named
-- volumes (the link to docker_storage). Forgotten after the retention.
CREATE TABLE container_sources (
  container TEXT PRIMARY KEY,
  agent_id TEXT, name TEXT, is_agent INTEGER NOT NULL DEFAULT 0,
  volumes TEXT,                   -- comma-separated volume names
  last_seen INTEGER NOT NULL
);

-- Docker's own cores and memory: the denominators for a container's share (on Docker Desktop
-- that is its VM — 8 GB of a 16 GB Mac — not the machine). One row.
CREATE TABLE docker_host (id INTEGER PRIMARY KEY CHECK (id = 1), ncpu INTEGER, mem_total_mb INTEGER, updated_at INTEGER);

-- Disk Docker holds, one set of rows per reading: kind 'volume' (name = the volume;
-- reclaimable_mb = its size when no container uses it), 'layer' (name = a container, its
-- writable layer), 'images' and 'build_cache' (totals; reclaimable_mb = what no container /
-- no build uses). A size Docker could not compute is NULL.
CREATE TABLE docker_storage (ts INTEGER NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL DEFAULT '', size_mb INTEGER, reclaimable_mb INTEGER);
CREATE INDEX idx_docker_storage_ts ON docker_storage(ts);
CREATE INDEX idx_docker_storage_kind_ts ON docker_storage(kind, name, ts);
```

## Costs Database (`costs.db`)

What each agent spent, **as its own OpenClaw priced it** — Rev4a computes no cost here.
Every model in the synced `rev4a` provider block carries its price
([GATEWAY.md](GATEWAY.md#costs-openclaw-prices-every-call)); each agent's OpenClaw prices
every call with it, and the daemon copies the figures here, so a stopped or deleted agent
keeps its history.

**Location:** `data/costs.db`, next to `events.db`, resolved like `metrics.db`.
**Created by** the daemon when it starts. It has two writers: the daemon (its own tables) and the dashboard's provider proxy, which writes `proxy_usage_hourly` and may create that table before the daemon has run. The queries are in `lib/agent-costs.ts` (spend) and `lib/cost-reconciliation.ts` (`vendor_balance`), on a read-only handle from `lib/costs-db.ts` — for
`GET /api/costs/usage`, `GET /api/costs`, `GET /api/costs/agent`, the SSE stream and
system-health. No file yet → the API answers `available: false`. If the daemon
cannot open it, it logs `[COSTS] disabled` and the rest of the daemon keeps running.
**Collection:** 20 s after the daemon starts, then every 5 minutes. First every **running**
container with an `AGENT_ID` label gets one short call, so that the ones whose index needs
rebuilding do it in parallel; then, one at a time, two Gateway calls through
`docker exec … openclaw gateway call` on the agent's port 3000 (token resolved inside the
container, never on the host's argv), both with `agentScope: "all"` over the last 30 UTC
days: `usage.cost` (per day, split into input / output / cache read / cache write, and
the calls it could not price) and `sessions.usage` (per model per day, and the 50 most
recent sessions). OpenClaw answers from an index of its transcripts that it rebuilds
after a price change or a restart; an answer whose `cacheStatus` is not `fresh` is never
stored — asked up to 6 times, 20 s apart (a rebuild took about 60 s on the VPS, from
4 to 290 transcript files alike), then the previous figures stay and the container's row
records the error — OpenClaw's own reason ("Gateway not reachable…") or how long the index
stayed unfresh. An answer missing its lists is refused before anything is deleted. An agent with nothing in the range answers without
`cacheStatus`, which counts as fresh.
**Days** are UTC dates, OpenClaw's default and the clock DeepSeek's rates follow.
**Retention:** the last 30 days are rewritten on every pass (late or repriced calls land in
the right day); older rows are kept as last read.

```sql
-- One row per container per UTC day with any use: OpenClaw's usage.cost daily entry.
CREATE TABLE agent_cost_daily (
  container TEXT NOT NULL, date TEXT NOT NULL,          -- 'YYYY-MM-DD'
  input INTEGER, output INTEGER, cache_read INTEGER, cache_write INTEGER, total_tokens INTEGER,
  cost REAL, input_cost REAL, output_cost REAL, cache_read_cost REAL, cache_write_cost REAL,
  missing INTEGER,                                      -- calls OpenClaw could not price
  PRIMARY KEY (container, date)
);
-- Per model per day: sessions.usage aggregates.modelDaily. Rows with provider `openai` (or the
-- legacy `openai-codex`) are ChatGPT subscription calls, rows with provider `claude-cli` are Claude plan
-- calls (see agent_cost_claude_cli below): no schema change for them, the readers subtract them from
-- agent_cost_daily (which has no provider) and show them apart, see lib/agent-costs.ts. This table is
-- rewritten over the whole 30-day window on every pass, so the `claude-cli` label is a function of
-- (container, UTC date) and can never count a call twice.
CREATE TABLE agent_cost_model_daily (
  container TEXT NOT NULL, date TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL,
  tokens INTEGER, cost REAL, calls INTEGER,
  PRIMARY KEY (container, date, provider, model)
);
-- One row per session seen; its figures are the session's total over the 30-day window.
-- `provider` is the session's current provider: when agent_sessions.provider is NULL it decides
-- `uses_subscription` for the Lineage (openai/openai-codex = ChatGPT subscription, claude-cli = Claude plan, no spend shown).
-- OpenClaw itself stores a Claude Code turn as provider `anthropic` with cost 0; the daemon stores it as
-- `claude-cli` when the session's last activity falls on a day the agent's Claude Code rule was on.
CREATE TABLE agent_cost_sessions (
  container TEXT NOT NULL, session_id TEXT NOT NULL,
  session_key TEXT, label TEXT, agent_id TEXT, provider TEXT, model TEXT,
  tokens INTEGER, cost REAL, missing INTEGER,
  first_activity INTEGER, last_activity INTEGER,        -- Unix milliseconds
  PRIMARY KEY (container, session_id)
);
CREATE INDEX idx_cost_sessions_last ON agent_cost_sessions(last_activity);
-- The UTC days an agent's Claude Code rule was on (`agents.defaults.models["anthropic/*"].agentRuntime.id`
-- is `claude-cli` in its openclaw.json, written by Connect). The daemon reads that file once per agent per
-- cost pass (fixed `cat`, 8 s deadline), opens an interval from today when the rule is read on and moves
-- `last_on_date` to today on every later "on" read; an "off" read closes it at `last_on_date` (the last
-- date the rule was SEEN on, not today), and a failed read changes nothing. An open interval covers days
-- up to `last_on_date` only, so days after the last good read are never claimed. A row of provider
-- `anthropic` on a covered day is stored as `claude-cli` (lib/claude-cli-label.js) UNLESS its cost is above
-- 0: Claude Code turns are stored with cost 0 or none, and a priced row is paid API spend (OpenClaw merges
-- the paid calls and plan turns of one model and day into one row; a mixed row stays paid, which is the
-- correct money). Remaining approximation: a zero-cost `anthropic` row on a boundary day (the day of
-- Connect or Disconnect) is counted as plan usage even if it was a free paid call. Older rows are never
-- rewritten. Created with IF NOT EXISTS; `last_on_date` is added with a guarded ADD COLUMN when missing.
CREATE TABLE agent_cost_claude_cli (
  container TEXT NOT NULL, since_date TEXT NOT NULL, until_date TEXT, last_on_date TEXT,   -- 'YYYY-MM-DD'; until NULL = still on
  PRIMARY KEY (container, since_date)
);
-- The check against the bill: at most once an hour, after a pass, each vendor's own figure
-- and, read at the same moment, the agents' cumulative priced total for that vendor's
-- models (agent_cost_model_daily rows whose model starts with '<vendor>/'). Kept 400 days.
CREATE TABLE vendor_balance (
  ts INTEGER NOT NULL,        -- Unix ms
  vendor TEXT NOT NULL,       -- 'deepseek' | 'openrouter' (a key must be configured)
  currency TEXT,
  balance REAL,               -- DeepSeek: total balance; OpenRouter: credits − usage
  usage REAL,                 -- OpenRouter: lifetime usage (only grows); NULL for DeepSeek
  agents_cost REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (vendor, ts)
);
-- One row per container ever read: its name (AGENT_NAME) and how the last pass went.
CREATE TABLE agent_cost_sources (
  container TEXT PRIMARY KEY, agent_id TEXT, name TEXT,
  collected_at INTEGER,       -- last stored pass, Unix ms
  attempted_at INTEGER,       -- last attempt, Unix ms
  error TEXT,                 -- why the last attempt stored nothing; NULL after a good one
  missing_by_model TEXT       -- JSON {"rev4a/<model>": calls} over the 30-day window
);
-- What the Rev4a provider proxy metered: one row per UTC hour, caller and model. The proxy
-- (the Next.js process, app/api/provider/upstream.ts) adds to it after every upstream answer,
-- streaming or not, errors included; the daemon creates the table (CREATE IF NOT EXISTS, the
-- proxy does too) and deletes rows older than 400 days. Columns are increments: the writer
-- upserts and adds. See lib/proxy-usage.js.
CREATE TABLE proxy_usage_hourly (
  hour INTEGER NOT NULL,      -- start of the UTC hour, Unix seconds
  agent TEXT NOT NULL,        -- known AGENT_ID from proxy token; legacy header fallback (see PROVIDERS.md); unknown otherwise; assistant for PULSE
  provider TEXT NOT NULL,     -- upstream provider ('deepseek', 'openrouter', ...)
  model TEXT NOT NULL,        -- upstream model id, without the provider
  calls INTEGER NOT NULL DEFAULT 0,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,      -- includes cached_tokens
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  cached_tokens INTEGER NOT NULL DEFAULT 0,      -- prompt tokens served from the provider's cache, when it reports them
  errors INTEGER NOT NULL DEFAULT 0,             -- non-2xx answers and calls that failed before any answer
  no_usage INTEGER NOT NULL DEFAULT 0,           -- 2xx answers without a usage report (a stream cut before its last chunk, or by an upstream error after a 200)
  cost REAL NOT NULL DEFAULT 0,                  -- USD, priceAt() of the model at the time of the call; 0 when it has no price
  PRIMARY KEY (hour, agent, provider, model)
);
```

`proxy_usage_hourly` is the proxy's own meter, next to what each agent's OpenClaw recorded
(`agent_cost_daily`): it counts every call the proxy carried, including those an agent never
records (a failed context compaction is not in OpenClaw's usage). The Costs page shows both and counts the larger.
SEC-20 changes only caller attribution: derived tokens identify a known agent, ignoring
the compatibility header; ids outside the known set become `unknown`. The known set
is the historical `agent_id` / `container` values in `agent_cost_sources`, cached for
at most 60 s. Deletion does not prune them, so a retained deleted id still receives
attribution, just like a legacy header naming it. Deletion removes the container
holding the token; rotate the shared gateway key to revoke all tokens, then sync
running agents for fresh credentials (stopped containers also sync). Shared-key and
`REV4A_API_KEY` calls keep the existing bounded header rules. No schema or historical
figures change. See PROVIDERS.md for sync and rollback notes.
It is additive: a release without it ignores the table, and an install without it (before the first update) has
none until the daemon or the first proxied call creates it.

## Credentials Database (`credentials.db`)

The credential hub uses a **separate SQLite file** (`credentials.db`) alongside
events.db in the same data directory. It stores credentials that can be switched
on, per agent, and delivered through OpenClaw (see `credential_assignments`).

**Location:** `data/credentials.db` (same directory as `events.db`)
**Custom path:** Set `REV4A_CREDENTIALS_DB` env var to override.
**WAL mode:** Enabled.
**File mode:** `credentials.db` and its `-wal` and `-shm` companions are `0600`, readable
by their owner only, like `.env`, `provider-keys.json` and `agents-token.json`. A new file
is created that way instead of inheriting the process umask; an install from an earlier
release with `0644` files is tightened at every server start (`instrumentation.ts` calls
`secureDbFiles` from `lib/credentials/file-mode.ts`), and again by `bootstrap()` in
`lib/credentials/db.ts`, once per process: before SQLite first opens the database, and after
it, because SQLite creates a database path that is a symlink to a missing file itself, under the
umask. If the chmod
fails — a read-only filesystem, Windows, a process that is not the owner — it is logged
once per file and the vault keeps working.

### `credential_profiles` — credential hub metadata

```sql
CREATE TABLE credential_profiles (
  id TEXT PRIMARY KEY,
  provider_id TEXT NOT NULL,
  label TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  secret_masked TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_synced_at INTEGER
);
```

`last_synced_at` records the last successful delivery. A failed delivery changes
`status` to `error` without stamping a new sync time; a successful removal also
leaves the last delivery time intact.

### `credential_secrets` — stored secret payloads

```sql
CREATE TABLE credential_secrets (
  profile_id TEXT PRIMARY KEY,
  payload TEXT NOT NULL
);
```

Most providers store raw JSON in `payload`. An operator with a valid session can
reveal those credentials. Cloudflare uses the same columns and stores a versioned
AES-256-GCM envelope. The owner-only `credentials.db.cloudflare-key` file sits
beside the database and is created when the first Cloudflare profile is added.
Keep it with database backups. The envelope is bound to the profile ID.
If an encrypted envelope exists, writes require a key that can decrypt at least one
existing Cloudflare envelope. On read, Rev4a tries to tighten group or other
permissions to 0600. A missing, damaged or mismatched key has separate recovery
instructions from a permissions error. Fix the file owner or mode on a permissions error. Cloudflare switch-off can record an excluded agent ID
alongside the opaque envelope so its old hash stays revoked after key recovery.
Disconnect and Delete can clear an unreadable envelope without the key.

The encrypted Cloudflare payload holds state, client ID, redirect URI, access
and refresh tokens, expiry, granted scopes, connection time, and per-agent
assignment digests. A pending sign-in adds the state hash, PKCE verifier,
client ID, redirect URI, callback mode and expiry. A completed sign-in keeps its
opaque attempt ID for Cancel. Rev4a saves only the OAuth state hash and exposes
the grant summary, scope names, connection status and pending attempt metadata.
The optional plain `revokePending: true` field sits beside `cloudflareV1`. Every
encrypted write preserves it until Rev4a confirms revocation. An envelope without
the flag has no pending revocation. The profile row's
`secret_masked` stores the grant summary. There is no schema change.

### `credential_assignments` — which agent gets which credential

```sql
CREATE TABLE IF NOT EXISTS credential_assignments (
  profile_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,          -- container name
  enabled INTEGER NOT NULL DEFAULT 0,
  mode TEXT NOT NULL DEFAULT 'env', -- 'env' implemented, 'protected' reserved
  synced_at INTEGER,               -- last successful delivery (ms), NULL after a failure
  last_error TEXT,                 -- last failure with command stderr hidden
  pending_removal INTEGER NOT NULL DEFAULT 0, -- the last switch-off failed; retried at re-apply
  PRIMARY KEY (profile_id, agent_id)
);
```

Added with per-agent credential delivery (additive, created with `IF NOT EXISTS`). Holds no secret. The source of truth
for re-applying delivery after a recreate. Older releases ignore the table. `pending_removal`
is added to a table created without it by a guarded `ALTER TABLE` at startup. Rows are deleted
with their credential, and with their agent when the agent is deleted.
`last_error` never holds agent CLI output (SEC-37): delivery errors hide it
before they are stored, and an error longer than 500 characters is cut so that
the `gateway token mismatch` and `timed out or was killed` markers the startup
repair selects on survive. Schema version 1 (`PRAGMA user_version`): the first
open of a database written by an earlier release replaces every non-null
`last_error` once with a fixed text that keeps only those markers, in one
transaction with the version bump, and logs the count. A failure leaves the
database at version 0 and the next start tries again; until then every stored
error is returned in that fixed form (`storedErrorsClean()` in `lib/credentials/db.ts`). Earlier releases ignore
`user_version`, so a rollback reads the replaced rows as ordinary text. An error an
earlier release stores after a rollback is not replaced again on the next upgrade
(the database is already at version 1); it is overwritten by the next attempt of
that credential on that agent.

### `credential_audit_log` — append-only audit trail

```sql
CREATE TABLE credential_audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  profile_id TEXT,
  result TEXT
);
```

Actions: `create`, `update`, `delete`, `sync` (switched on), `desync` (switched off), `reveal`.

Nothing reads `credential_audit_log`: it is written by `appendAudit()` and exposed
through no route or view.

---

## Migrations

**Dropped in 1.22 (LIN-6): `sessions` and `lineage`.** Since 1.21 Lineage reads `agent_sessions`, and the old
host-poll tables had no reader and no writer. `initializeRev4aDb()` (`lib/db-bootstrap.mjs`, run by the
dashboard at startup, through `instrumentation.ts`; a busy database is retried on the next `openDb`) is the only dropper:

```sql
DROP INDEX IF EXISTS idx_sessions_updated;
DROP INDEX IF EXISTS idx_sessions_started;
DROP TABLE IF EXISTS sessions;
DROP TABLE IF EXISTS lineage;
```

It first looks in `sqlite_master` and does nothing, with no write lock, when they are gone, so it is safe to run
twice and on a half-migrated file. One log line when something was dropped. No `VACUUM`: SQLite frees the
pages of a dropped table in one transaction without rewriting the file, and later writes reuse them (the file
does not shrink). The daemon no longer creates the tables. The obsolete host-poll history is lost; 1.21.x is
unaffected, 1.20.x and earlier then show an empty old Lineage.

For future schema changes, add a guarded, idempotent step to `lib/db-bootstrap.mjs` (additive columns) or a `try/catch` ALTER TABLE block in `daemon.js` for tables only the daemon owns.

## Integrity Check

```bash
sqlite3 events.db "PRAGMA quick_check"
# Expected output: ok
```

**Current location on VPS:** `/path/to/rev4a/data/events.db`

The `REV4A_DB` env var is set in the systemd override file at `/etc/systemd/system/rev4a.service.d/env.conf`.
