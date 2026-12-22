# Data Freshness in Rev4a

> **Last updated:** 2026-12-11

Understanding how current the data in Rev4a is — and what is truly real-time vs. periodically updated.

Most dashboard background polls pause in hidden tabs and refresh on return. The `/remote-access` page and the polls that follow a running job (backups, restores, recreates, updates, edits and sign-ins) still poll while hidden.

## Domain mode

Since 1.30.0, **Remote access** reads the local Caddy configuration on opening. With Domain mode
active it also checks DNS once. **Check** refreshes both status and DNS for a valid dashboard
hostname. The server queries the dashboard and a fresh wildcard probe and reuses results for ten seconds.
The `routes` count reflects agent routes in the managed Caddy file on disk when its status is OK.

## Agent ports

Since 1.30.0, the agent panel's **Ports** list samples the container's TCP listeners when
the panel opens, when running state or port bindings change, and on Refresh. The status is
unknown when the container is stopped or paused or its TCP tables cannot be read. Public URLs
and their auth status reflect the applied managed routes at the time of the read. The saved
**Requires sign-in** switch can show a preference for a dev port before its route is active.

---

## Session data

**Update frequency:** every 30 seconds while one of an agent's sessions is running, about
every 60 seconds when it is idle (longer for an agent that does not answer)

The daemon reads each running agent's sessions from inside its container, one agent at a
time (a read takes 5-12 seconds). Session statuses and token counts are therefore up to a
minute behind reality, a little more with many agents. A stopped agent keeps its sessions,
marked as gone. The Mac's own OpenClaw (outside Docker) is not read.

**What this means for PULSE:** if you ask "is Argus working right now?", the answer reflects
data that is up to a minute old.

---

## Event feed

**Update frequency:** every 5 seconds (via SSE stream)

The `/api/stream` endpoint checks for updates every 5 seconds. It sends:
- New events (session_started, subagent_spawned, session_ended, session_failed, session_aborted, system_anomaly). Dashboard tabs resume by ID and database generation instead of replaying the backlog. The first poll without a checkpoint also sends the dashboard's latest 50 rows by timestamp, even if the table is empty.
- A session snapshot on connect, then changed or removed rows for dashboard tabs that request deltas. A large change sends a fresh snapshot.
- Today's cost total

Session updates can reflect changes the daemon stored, changes to session costs, or rows aging
out of the live window. The delta stream also rechecks the list every 60 seconds to catch
changes the cost signature can miss. Home and Lineage can display a cached snapshot while
waiting for live data, and make a fallback request if no live session list arrives within
4 seconds or the stream errors first. Both graphs fetch additional session history for the
30-day and all-time periods.

Dashboard Event history reads 30 events at a time from the 30-day retention window,
using the selected type group and agent. New matching events are added as the live stream
delivers them, in time order; an event older than the oldest row on screen appears only after
Load more. Event history subscribes before the first read and rechecks page one when the stream
first establishes a checkpoint, accumulates more than 50 arrivals between polls, detects file
replacement or a highest event id below its checkpoint, and when more than 200 matching arrivals
come in while a page is loading. Older rows remain available through Load more. Ordinary arrivals do not reread pages.

The event feed is as close to real-time as Rev4a gets. However, events are
written by the daemon — session events by its reads of the agents (every 30 to 60 seconds),
system anomalies by its machine sampling — so an event that just happened may take up
to about a minute to appear, plus up to 5 more to reach the browser.

---

## System metrics (CPU, RAM, disk)

**Update frequency:** every 30 seconds, sampled by the Rev4a daemon on its own timer
(it does not depend on OpenClaw being installed on the host). The System page refreshes
every 30 seconds too, so a figure is at most about a minute old.

**Retention:** 30 days, in their own database (`metrics.db`).

Shown on the **System** page (`/system`) — current CPU, memory, swap and storage, and
their history over 1 hour, 24 hours, 7 days or 30 days. The Dashboard's Machine card
shows current CPU, RAM and fullest disk with a small line of the last hour next to CPU and RAM.
If the newest sample is older than 90 seconds the page says
the collector is not running instead of showing stale numbers as current.

---

## Container consumption (System page, Containers page, agent panel)

**Update frequency:** every 60 seconds for CPU, memory, processes, network and block I/O of
each running container. The daemon starts its first reading of the disk Docker holds (volumes,
writable layers, images, build cache) 25 seconds after startup. After each successful reading
it waits 20 times the measuring time, with a minimum wait of 10 minutes and a maximum of 60.
A failed pass retries after 30 minutes. A reading older than two hours is flagged on the System
page and in the agent panel. Orphan-volume sizes also come from the latest reading and show its
age when old. Both samplers run on their own timers and keep 30 days in `metrics.db`. The first
CPU figures take about 20 seconds after startup because they need two readings. A stopped
container leaves a gap in its charts.

CPU is a share of Docker's cores and memory a share of Docker's memory: on Docker Desktop that
is its virtual machine (for example 8 GB of a 16 GB Mac), on a server it is the machine. If the
newest sample is older than three minutes the System page says it is not collecting — the
figures still on show are the last known ones, not live. The agent panel stands its "now" rows
down, and the Containers page clears its usage row rather than leave stale figures. A container
still seen in Docker's list but without fresh statistics says "no data", not "stopped".

## Spend and sessions (Agents list)

The visible Agents list refreshes these figures every 15 seconds and when you return
to the tab. The dollar amount is estimated spend for metered calls through the
Rev4a provider proxy since midnight in the dashboard time zone. The estimate uses
the Rev4a price catalogue and includes usage recorded under the agent ID and its container name. Unpriced models and calls with no usage data contribute
zero. Subscription calls and the `assistant` and `unknown` buckets are excluded.
If midnight is partway through a UTC hour, the whole starting hour is included.

The daemon collects the sessions of each running agent in turn, so a change can
take a few minutes to appear. The row shows the number running and the number of
those that are sub-agents. A fresh zero is **idle**. If the last observation is
missing or over ten minutes old, the row shows a dash. An agent with no session
rows also shows a dash. Stopped agents show only positive spend. Hover over the
figures to see when the dashboard refreshed them. The line dims when the last
successful snapshot is over 60 seconds old.

## Agent costs (Costs page)

**Update frequency:** every 5 minutes. The Rev4a daemon asks each running agent
what it spent and keeps the figures in their own database (`costs.db`); the page
refreshes every minute. An agent whose figures could not be read recently is listed
under **Not current** with the reason.

Next to them the page shows what the Rev4a proxy metered per agent: it is written
as each call finishes (a streamed call when its stream ends), so it is current to the
minute; the page counts the larger of the proxy's and the agent's figure. Agents
receive their proxy identity in the background startup provider sync. The
dashboard can accept requests while that sync is pending. Calls without an
identity are listed as "Unidentified callers".

The agent figures are computed by each agent's own OpenClaw, with the prices Rev4a writes
into the agent for every model. A call to a model without a price is counted but not
priced: the page lists those under **Calls without a price**. Days are UTC. DeepSeek
bills half price off-peak; Rev4a switches the agents' prices at each change, so each
call is priced at the rate it ran at.

## Cost totals (dashboard)

The dashboard's "Spent today" card and "Spent by model" list, and **Resources → Costs** in an
agent's panel, show the agents' own figures for today (UTC day): up to 5 minutes behind the
agents. The Costs page's Spent can be higher: it counts, per agent, the larger of the agent's
figure and what the Rev4a proxy metered, and the proxy's figure is written as each call ends,
not every 5 minutes. Calls made with a ChatGPT subscription are in none of these figures; the Costs page's *ChatGPT subscription* and *Claude subscription* sections show them from the same 5-minute readings. The vendor readings behind *Against the bill* on the Costs page are taken
once an hour.

## Update screen

While Rev4a updates itself, the "Updating Rev4a" screen polls `GET /api/update-status` every
3 seconds. Outside an update every open tab polls it every 30 seconds, which is how a tab
learns that an update started in another tab or from a terminal.

---

## Cron jobs

**Update frequency:** on demand (fetched live from OpenClaw gateway on page load)

Cron status (last run, next run) is fetched directly from the OpenClaw gateway each time the Crons page is loaded. It is not stored in the database.

**Note:** if the OpenClaw gateway returns a scope-blocked error when listing crons, Rev4a may show no crons even if crons exist. This is an authorization scope issue, not a real absence of crons.

---

## Agent configuration

**Update frequency:** on demand (read from `openclaw.json` on each request)

The agents list, Telegram accounts, and bindings are read directly from
`openclaw.json` each time they are requested.

There is no page or route for this any more: per-agent settings are reached from
the agent's detail panel on the Agents page.

## Subscriptions (ChatGPT / Codex and Claude)

Each agent's status is read live. ChatGPT usually answers in about 0.5 s. Failed ChatGPT
reads retry after 1 s and then 2 s. A timeout is retried once at most, for a worst case of
about 27 s. Claude status is one read with a 40 s exec timeout. Read errors appear with a
Retry button. Each provider's model list is fresh for 10 minutes. A read can reuse a list
under 60 minutes old while one background refresh runs per account. The response includes
`readAt`, the oldest contributing read time in epoch milliseconds, or null for an empty list.

Quota results are fresh for 3 minutes per account. On a read, a last good result under
30 minutes old can answer with its original `readAt` and `stale: true` while a shared
background refresh runs or after a refresh failed. `refreshing` indicates a read in flight
for that account (a background refresh or a manual Refresh from any tab). If a refresh fails, its request can report an error while ordinary
polls keep the last good reading that is still under 30 minutes old. Background retries wait
one cache interval. Once a reading reaches its maximum age, requests wait for a read unless
a failure is already cached within the cooldown. A connect or
disconnect drops the model lists and the Claude quota readings; a ChatGPT quota reading stays,
because the quota belongs to the account. The Subscriptions
page and Model tab's subscription line read usage every 60 s while visible and when the
browser tab gets focus. **Agents → Overview** reads each connected account as soon as its
connection check completes, then refreshes quota after 3 minutes while the browser tab is
visible. When it becomes visible again, Overview refreshes once if the last read is due.
Leaving Overview cancels its requests and timers. The container list is cached for 5 s and
the account-to-agent lookup for 60 s. The Claude login dialog polls the in-memory job every
2 s while it runs.

**Refresh** sends `refresh=1` to wait for a quota read started after the request. **Check again**, the automatic
checks after **Open claude.ai**, and Claude model setup send `refresh=1&terms=1`.
`terms=1` selects a Haiku-only check, shares in-flight probes and limits new probes to
one per 10 s per account. Ordinary Claude quota reads use the local, zero-token
`/usage` command and fall back to Haiku on failure. Terms answers live in a separate
in-memory register. Ordinary reads check the terms on the first read after server start,
every 30 minutes after a "not required" answer and at most once per 60 s while a notice
is pending. After a failed probe, ordinary reads wait 3 minutes before retrying it. An
ordinary read with usable quotas answers while terms are checked. When a forced quota read
falls back to Haiku, it uses a probe started after the request.

The dashboard's **Subscriptions** section refreshes every three minutes while visible and when
you return to the tab. It shows accounts with a known email and usage from a running agent.
The usage API recalculates expected use and time left at response time. A run-out estimate
uses the usage observation time to measure the rate, with samples 30 minutes to three hours
earlier from the same reset when available. Otherwise it uses the time elapsed in the
window at the observation. Verified provider readings can add one sample per window every
five minutes. History is kept about eight days and pruned on the next write.

## Agent base image

**Update frequency:** every 2 seconds during a download or for 30 seconds after a download action, otherwise every 60 seconds

`GET /api/agents/image-status` lists the supported OpenClaw versions downloaded and
compares them with the versions the registry publishes, and checks that each downloaded version is the image build this release expects (a newer build of the same version shows as outdated). The registry list is refreshed
at most every 10 minutes, so a newly published version can take that long to appear.
All image banners share one status read per poll. Polling pauses while the tab is hidden.
A read with no answer after 30 seconds is dropped and the next one follows on schedule.

The operation the banner triggers is a **`docker pull`**, not a build (unless the
pull fails and this repository's own Dockerfile builds that exact version, a
development fallback). While it runs the banner shows the percent of layers
finished and the latest line of docker's output; the bar is indeterminate until a
percent can be computed (while the version is resolved and the layers are listed,
and during the local-build fallback). The percent never goes down and stops at 99:
completion is announced by the outcome, not by 100%. A **Cancel** button, offered
once the download is running, stops it — the `docker pull`/`docker build` process is
killed, or never started if the cancel came first. A log is written server-side to
`/tmp/rev4a-download-<timestamp>.log`, but nothing in the dashboard reads it.

The outcome comes from the server's own record of the last download: "ready" and
"canceled" show for 3 seconds, a failure stays until the next action. An outcome
that happened while the Agents page was closed or reloading is still reported if it
is less than 30 seconds old.

---

## Memory / context files

**Update frequency:** on demand (files read from disk on each request)

The Context page reads the agent's workspace inside its container each time, and the server keeps the answer for 30 seconds per agent (Reload skips it). It holds sizes and times only, never file contents.

---

## What is NOT real-time

| Data | Why it may be stale |
|---|---|
| Cron sessions older than 7 days | The daemon prunes cron session rows after 7 days |
| Sessions never polled by daemon | If the daemon was down, sessions from that window are missing |
| Costs before Rev4a was installed | Historical data before the first daemon run is not available |
| Events older than 30 days | The daemon deletes every event older than 30 days, whatever its type |

---

## How to check if data is fresh

System health is a card on the **Dashboard**, not a page of its own. Its checks
cover session runtime, the daemon heartbeat, failed runs in the last 24 hours
("Failed runs (24h)": failed or timed-out runs), what the agents spent today, and cron jobs. CPU, RAM and disk are on the System page (`/system`)
and the Dashboard's Machine card instead.

The Dashboard's cron check shares a 60-second freshness TTL with the Crons
page and can show its last result while a refresh runs, even after a cron
change. Model configuration and Telegram status use a 30-second TTL. The Agents
list browser approval badge uses a 120-second TTL. An outside pairing change
can take about 2.5 minutes to appear on the visible list under normal
conditions. The first 15-second poll after the TTL can show the previous count
while a roughly 8-second read runs in the background. A subsequent poll shows
the fresh count. The Browser access panel reads live and shares successful
results with the badge cache. Approving, rejecting, renaming or revoking a
browser invalidates the cached device list and triggers a badge refresh.

To check directly on the server:
```bash
sqlite3 ~/.config/rev4a/data/events.db \
  "SELECT datetime(MAX(ts)/1000, 'unixepoch', 'localtime') FROM events"
```

The database lives under the Rev4a data directory, which defaults to
`~/.config/rev4a/` and moves with `REV4A_DATA_DIR`. It is not inside the repo.
