# Rev4a — VPS Dashboard

> **Last updated:** 2026-12-26

A Next.js 16 dashboard for monitoring and managing the OpenClaw ecosystem.

**URL:** `http://<vps-ip>:3740` (or behind a reverse proxy of your choice)
**Port:** 3740
**Process manager:** `rev4a serve` (single command). Production: systemd service (`rev4a.service`).
**Repository:** `github.com/Flame0510/rev4a.git` (branch: `main`)

---

## Unreleased

- **BUG-110** — Credentials warns when a previous GitHub token may still be on an agent and offers to restart the affected agents that are running. Paused agents stay listed until resumed and restarted or the notice is dismissed.

- **BUG-107** — A GitHub credential is no longer delivered again when the agent already uses that exact token. Until now every agent start, restart, update, recreate, restore and edit, and every automatic retry made OpenClaw write one more private GitHub profile on the agent and keep the previous one until the agent's next Gateway restart. Now these automatic deliveries check the agent's active GitHub identity first and write no new GitHub profile when it already holds the token; a new or different token is delivered as before. Switching a credential on, **Redeliver** and the legacy `POST /api/credentials/[id]/sync` still always write a fresh profile, so they keep repairing a damaged one. A replaced or switched-off GitHub token still stays on the agent volume until the agent restarts: revoke it on GitHub to cut it off at once. Nothing to migrate.
- **BUG-108** — The GitHub field on the Credentials page now recommends a fine-grained token, which can be limited to the repositories an agent needs, and links to GitHub's fine-grained token page. A classic token still needs the `repo` and `read:org` scopes.

## 1.53.0 — Agents can send files up to 100 MB

- **FEAT-38** — Agents can send bigger files. On OpenClaw 2026.9.9 or newer, Rev4a raises OpenClaw's attachment cap once per agent to 100 MB (it was 20 MB in the dashboard chat), and caps Telegram at 50 MB, Telegram's own upload limit (OpenClaw's Telegram default was 100 MB, so a bigger file failed late), so an agent can deliver an app build such as an Android APK in the dashboard chat or on Telegram. Values you already set are kept; the Telegram cap is not written when your own global cap is below 50 MB or Telegram uses a self-hosted Bot API server. Channels without their own cap, such as Mattermost, also accept incoming files up to 100 MB. Running agents get it after the update, stopped agents when they next start, and Telegram's cap arrives when you connect Telegram. Applying it reconnects Telegram once. The agent rules now say to send app packages inside a `.zip`: OpenClaw refuses a raw `.apk` whatever the cap. Files you upload in the dashboard chat are still limited to about 19 MB by OpenClaw.

## 1.52.1 — Home tabs keep each other's filters, safer OpenClaw defaults checks

- **BUG-106** — Two Dashboard tabs open at the same time no longer undo each other's saved Lineage filters. Changing the period in one tab and **Active only** in the other used to keep only the last tab's whole view; now each change reads the saved filters again and replaces only the one it touched, so both are there on the next reload (changes made in the same instant in two tabs can still overwrite each other). Nothing to migrate.
- **DEBT-14** — The OpenClaw defaults (for now `browser.noSandbox`) are applied only when the agent image's version label is exactly an OpenClaw version. A custom image labelled, for example, `ThirdParty/2026.12.3` or `2026.9.3-beta.1` is now skipped as an unknown version instead of being patched. Rev4a's own images are not affected.
- **DEBT-13** — When several starts or restarts of the same agent land together, Rev4a waits for its Gateway once and checks the OpenClaw defaults once, plus one more check if a restart lands during it (or one fresh wait if the shared one ends before its Gateway is ready), instead of once per action. That wait stops trying ten minutes after it started, counting the Gateway and config-lock waits too; a Gateway wait or check already under way when the ten minutes pass still finishes. After a dashboard update the log names the agents whose defaults check is retried ten minutes later. On a test machine with 25 simulated agents (each patch held 3 seconds, about what the real OpenClaw CLI takes) the startup check finished in under a minute and the dashboard stayed responsive; a real fleet was not timed.

## 1.52.0 — A faster Credentials page, a working browser in every agent, Lineage filters that stay

- **UX-33** — The Dashboard's Lineage widget remembers its filters (period, agent, Active only) in this browser, so they stay set when you open another page and come back, not only on reload. **Active only** now starts on. The Dashboard keeps these filters out of its address: an old link with filters in it opens on the saved filters. Going back to an earlier version needs nothing: the saved choice is simply ignored.
- **PERF-22** — The Credentials page is much faster. The cards appear as soon as the saved credentials are read, running agents show "Checking…" while Rev4a reads what they hold, and that check no longer calls GitHub, Vercel and Supabase in every agent, nor starts the OpenClaw CLI for every agent. The CLI fallback runs only when a Cloudflare profile exists and an agent’s Cloudflare config cannot be read directly: the config is missing or unreadable, uses includes, is not plain JSON, or has a variable in the URL. You can switch credentials on or off for up to three different agents at the same time (one change at a time on each agent), and after a switch Rev4a checks only that agent again. If the check fails as a whole, or the check of one agent after a switch fails, **Retry** checks the agents again; an agent that does not answer the first check shows as unreachable until the page is reloaded. You can still switch off assigned Cloudflare access without an agent status check.
- **FEAT-37b** — Rev4a applies missing OpenClaw tool defaults once per agent, on Create, in the background after a dashboard update, or when a stopped agent next starts from Rev4a. The first default, `browser.noSandbox: true`, lets an installed Chromium start without its own process sandbox (the agent container is the isolation boundary). Rev4a keeps existing values and skips the write on unknown or unsupported OpenClaw versions or when the plugin settings keep the Browser plugin from loading. To opt out set `browser.noSandbox` to `false`, which every Rev4a version respects. Deleting the key also works, but only after a successful check has recorded it (Create records it right after its write, best-effort; on existing agents the first check that completes after the update records it).

## 1.51.2 — Safer .env and skill saves, a live event feed that starts now

- **BUG-91** — Saving settings in Config, applying an access preset and setting the first password now replace `.env` in one step. A full disk or a crash during the save leaves the previous file as it was, instead of cutting it short and losing settings and secrets. What changes for unusual setups: the folder that holds `.env` (for a linked `.env`, the folder of the file it points to) must be writable by the user Rev4a runs as, a writable file is no longer enough; a `.env` mounted on its own into a container can no longer be saved from the dashboard (mount its folder); hard links to `.env` are no longer updated, and a link that points nowhere is refused. When Rev4a does not run as root, a saved `.env` belongs to its user with mode 0600: other accounts that read it through its group lose access, and making the file read-only no longer blocks a save. A crash in the middle of a save can leave a private `.env.tmp-*` file next to `.env`, safe to delete. The format does not change, and going back to 1.51.1 needs nothing.
- **BUG-90** — Skills page: a `SKILL.md` can be edited only after it has been read. If the read fails or is still running, **EDIT SKILL.MD** is disabled, and a failed read says why and offers **Retry**. Before, the editor could open empty, and saving it replaced the file. A save also stays with the skill it started on: selecting another skill while it runs no longer puts the first one's text into the second.
- **BUG-98** — The Dashboard and Lineage start with the latest events instead of replaying the backlog. Event history stays up to date across initial loading and reconnects. After a large gap or a replaced event database, Event history returns to its first page; older rows are still available through Load more. No data migration is needed. Reload any dashboard tab left open during the upgrade to get the new behavior.

## 1.51.1 — A clearer Subscriptions widget

- The Subscriptions widget on the Dashboard draws a thin line between accounts, so the usage lines of one account no longer run into the next.

## 1.51.0 — Faster subscription connect and disconnect

- **PERF-21** — Disconnecting ChatGPT or Claude takes fewer steps in the agent. Claude Connect reports success as soon as the agent is signed in and configured. The Anthropic terms check now runs after that: when Rev4a then sets the agent's first model, a terms notice appears on the subscription row instead of in the sign-in dialog (an agent that already has a model shows it in its usage line); on a slow host the row can show "Setting the model…" for up to 75 seconds while that check ends, and a Disconnect started right after a sign-in waits for it. Each Connect, Disconnect and post-sign-in terms check writes one `[subscriptions]` line to the log with the time of each step (no email, code or link), to see where a slow one spends its time.

## 1.50.1 — A dashboard that fits medium screens

- The Dashboard fits better on medium screens: in the Subscriptions column each usage line puts its figures beside the name and the bar below, instead of squeezing them into four lines, and that column is wider below 1200 px. The Machine card shows a small line of the last hour next to CPU and RAM instead of two charts, so the top row is no taller than its other cards (the full charts are on System). The Lineage widget no longer enlarges a small tree past its normal size.

## 1.50.0 — A dashboard with the Lineage graph, a filterable event history and machine charts

- **UX-32** — The Dashboard shows a compact Lineage graph with a quick filter (period, agent, Active only); **Open in Lineage** opens the full graph with the same filter. The Dashboard period now starts at **1d** instead of 7 days (a `?period=` in the address still wins). **Event history** replaces Live Events on the Dashboard: filter by type (Errors, Sessions, Agents & system) and agent, click a row to open its session while the dashboard still lists it, and use **Load more** to go back through the 30 days of events Rev4a keeps. Over the graph the mouse wheel scrolls the page; pinch or Ctrl/Cmd + wheel zooms. The Machine card adds one-hour CPU and RAM charts, **Runtime & cron** replaces the two separate cards, and the quick links under Recommended actions are gone (they repeated the sidebar). Going back to 1.49.0 needs nothing: no data or settings change.

## 1.49.0 — The system rules reach GPT agents too, and Lineage shows each session's model

- **BUG-93** — Agents running on GPT (ChatGPT subscription) now receive the Rev4a system rules: until now only Claude sessions got them, so a GPT agent could, for example, start a dev server nobody could open and answer with a `localhost` link. Running agents are switched in the background after the update, without a restart. It needs an agent whose OpenClaw includes the Agent Guidance plugin (2026.12.3 does, 2026.10.10 does not); older agents keep working as before. An agent with less than 768 MB free under its memory limit is not switched until that much is free: Rev4a checks every 30 minutes. A GPT agent limited to 2 GB may never have that much free: raise its limit to 3 GB or more. An OpenClaw agent you add by hand inside a container receives the rules at a later check, with the same need for free memory. An agent whose OpenClaw config uses `$include` for its hooks, plugins or agents is left as it is. If your agent has a plugin allowlist (`plugins.allow`), Rev4a adds `agent-guidance` to it when it switches the agent; to keep the old method, add `agent-guidance` to `plugins.deny`. **Going back to 1.48.0:** agents keep their rules. If you added your own paths to the `bootstrap-extra-files` hook, write them down first: 1.48.0 replaces that list when you edit or recreate an agent. It also switches the hook on again, so Claude sessions of that agent can get the rules twice.
- **BUG-92** — On a phone or tablet, the Lineage graph now fits the screen every time it opens. Before, it could stay at full size with part of the tree out of view, on a page load or when you came back to the Graph tab, until you pressed **Reset view**. A graph with only a few sessions is no longer cut at the right edge. A very large graph can still need panning.
- **UX-31** — The Lineage graph shows the model of each session, when it is known, under its name, above the cost, so you no longer need to hover or open the session to see it, also on a phone. Only the model's short name is shown (`deepseek-flash`, not `deepseek/deepseek-flash`); the provider is in the session details. Nodes are a little taller, so a graph with many sessions can appear slightly smaller.

## 1.48.0 — A dashboard that stays responsive when Docker or npm is slow, services named in the agent panel

- **PERF-3e** — The dashboard stays responsive while the Create agent page loads, while it checks npm for a new version, and while you save a model or read, delete or promote an agent's skill, also when Docker or npm is slow. If the version check fails, Rev4a keeps the last known version and tries again after 1 minute, then at longer intervals up to 15 minutes, so the update banner can appear a little later. While a skill is being promoted, promoting it again, deleting it (from the agent or from the shared skills) or saving its shared copy is refused until the promotion ends. A model save that cannot get an answer from Docker about the agent now changes nothing and asks you to try again.
- **Credentials in the agent panel** — **Access → Credentials** now shows the service of each credential (GitHub, Trello, Supabase…) on the left and its name on the right, sorted by service. A credential name no longer needs to repeat the service: “Redazio” is enough. The switch-off notice that names a credential already delivered to the agent names its service too.

## 1.47.0 — Safer rollbacks, edits and creates, a faster Agents page, OpenClaw 2026.10.10 or later

- **BACKUP-3** — Older pre-update archives are now deleted after that agent's next successful OpenClaw update. Rev4a keeps the newest two across all source versions and protects the latest update's rollback archive. Copy any pre-update archive you want to keep for good to a location outside Rev4a's backups folder: going back to an older Rev4a does not bring deleted archives back. Recreate also cleans up older pre-recreate archives after a failure when the backup succeeded and cleanup was confirmed. **Maintenance → Backup** shows the archive count, total size, and what each archive was made for.
- **BUG-33** — Sync All, which also runs at every Rev4a start, no longer deletes an `auth-profiles.json` that OpenClaw has not imported, for example after restoring an old backup. It can hold a login and it can stop the agent from replying or starting, so Rev4a now renames it in the same folder and writes a line in the log. OpenClaw's `models.json` is no longer deleted either.
- **BUG-55** — Editing a stopped agent (name, ports, or removing a memory or CPU limit) no longer starts it. The change is applied and the agent stays stopped until you start it, also when Rev4a restarts in the middle of the edit. Let running edits finish before you go back to an older Rev4a: 1.46.0 starts an agent whose edit was cut off. If one of its ports cannot be opened, the error now shows when you start it.
- **BUG-58** — **Roll back** now runs its checks (Docker's CPU count, network, ports, backup file) before it stops the agent and restores the backup. When one fails, for example because Docker is slow to answer, the agent keeps running as it was and you can try again. Before, the agent could be left stopped with the old version's data.
- **BUG-89** — **Roll back** now reads the whole pre-update backup before it stops the agent. When the backup is damaged, the rollback stops with an error that says so and leaves the agent and its data as they were. Before, the current data was deleted first and a damaged backup left the agent with incomplete data. With a large backup the rollback takes longer, but the agent keeps running during the check. While a rollback runs, or while Docker still lists a helper of one that stopped, its backup can no longer be deleted from the agent's backup list (the delete says why); deleting it mid-rollback could leave the agent with no data.
- **BUG-56** — The CPU limit is now checked against the cores Docker can use, not the computer's. On Docker Desktop with a smaller virtual machine, a limit the panel accepted could fail with a raw Docker error. If Docker does not answer, setting a limit asks you to try again; agents without a limit are not affected. A saved default above Docker's cores stays saved, and the create page asks for a lower one.
- **PERF-3f** — Creating an agent no longer makes the rest of the dashboard wait on its Docker commands, also when the create fails and Rev4a cleans up after it.
- **BUG-87** — While an agent is being created, Delete, Start, Stop, Restart, Recreate, Edit, Update, Restore, backups and limit changes on it are refused with "This agent is still being created" instead of pulling it away from the create. A create whose agent does not become ready gives up after about 5 minutes and cleans up. Two agents created at the same moment with the suggested ports now get different ones; before, the second one failed. A gateway token saved during a create also reaches the new agent; if that fails, the create says so: use **Save & Sync** on the gateway token.
- **PERF-3d** — The Agents page asks Docker for its container and image lists once per refresh instead of up to eight times in total, so it loads faster when Docker is slow. Changes made through Rev4a show right away. Changes made outside it, for example with the `docker` command, can take about 3 more seconds to show for containers and 30 for images.
- **OC-13** — The oldest supported OpenClaw is now **2026.10.10**. Agents on 2026.9.3 and 2026.9.9 keep working and can still be updated and rolled back, but those versions are no longer offered: no new agents, downloads or new image builds for them, and new features are not checked on them. The Agents page lists these agents under **Needs attention**: open **Maintenance** and update them. Agents on 2026.10.10 or later need nothing.
- **BUG-88** — On the Credentials page, the switches of a busy agent (for example during an update, or while its Claude context limit is being saved) now unlock by themselves a few seconds after the job ends. Before, they stayed disabled until you reloaded the page. The reason is now written under the agent's row.
- **BUG-54** — Creating an agent on a busy computer is quicker and no longer warns about settings that were in fact applied. Rev4a now writes the system rules, shared skills and Gateway provider together with the model, instead of starting the OpenClaw command line once for each. Recreate, edit, update and restore check the agent's configuration after a timeout and report a problem only when the setting is really missing.

## 1.46.0 — Safer rollbacks and host backups, a context limit for long Claude chats, a sturdier agent image

- **FEAT-30** — On supported OpenClaw versions, long Claude Code chats compact at 300k tokens by default. Connected agents get the cap at dashboard startup while running. Existing caps take precedence. Change the per-agent setting under **Model → Context limit**. Running chats pick it up when they restart. Going back to 1.45.0 keeps the caps already written (OpenClaw still applies them) but has no control to change them: edit `models.providers.anthropic.models[].contextTokens` in the agent's `openclaw.json` by hand.
- **BUG-52** — Start, Restart, Move and start, Recreate, edits that rebuild a stopped agent and automatic recovery all keep it stopped when an unfinished OpenClaw rollback may have left its data half restored. Use **Roll back** under **Maintenance → OpenClaw Version** to restore the pre-update backup and start the previous version. Once the rollback helper has finished writing, restoring another compatible backup also clears the hold. Rev4a cleans up inactive rollback helpers even if the pre-update backup is gone. A rollback that failed or was cut under 1.45.0 or earlier left no record of how far it got, so if that agent's pre-update backup still exists the agent is held as well once it is stopped, even on the previous version. A Backup of such an agent while it runs starts it again at the end, unless a rollback helper is still writing or another rollback was tried meanwhile: the Backup then says why the agent stayed stopped. Roll back or restore a backup to clear it. Going back to 1.45.0 is safe: it ignores the two new update-history columns.
- **BUG-34** — Host backups now include the real files when `data/` or another top-level folder is a symlink. Previously the archive held only the link for that folder, so a linked `data/` left it without databases and restore refused it. A backup that would contain any other link now exits with status 1, lists the offending entries and removes the failed archive. To restore from a host with a linked folder, set `REV4A_DATA_DIR` to a fresh real directory. An in-place restore over the link is refused before the service stops.
- **BUG-86** — With Claude Code 2.1.346 or later in the agent, Subscriptions and the dashboard showed only the per-model weekly limit (for example Fable) of a Claude subscription. The 5-hour and all-models weekly limits are back; they appear again at the next usage read after the update.
- Switching a Rev4a credential on or off now preserves the agent's own `gh`, `supabase`, Trello and Notion CLI logins (DEBT-6). Credentials leaves files written by Rev4a before 1.17.0 in place and no longer counts them as installed credentials: an agent that holds only such a file now shows its switch OFF although the old token still works inside the agent, and the stored credential can be deleted. An agent created before 1.17.0 and never toggled since may still have those files. If you confirm they came from the old Rev4a delivery, remove them by hand inside that agent. The paths are `/root/.config/gh`, `/root/.local/share/gh`, `/root/.supabase/access-token`, `/root/.config/trello` and `/root/.config/notion`. You can also remove any obsolete Rev4a integration rows from `/root/.openclaw/workspace/TOOLS.md`.
- **BUG-81** — Gateway model toggles now save atomically. If the saved overrides file is damaged, the next toggle keeps it as `model-overrides.json.corrupt-<time>`. Gateway names the backup on the model row and reloads the other switches: they keep the choices Rev4a last read while it was running, or go back to their bundled defaults when it had none (the warning says which). The overrides file is now written with owner-only permissions (0600), a symlink at its path is replaced by a regular file, and the data directory must be writable. Overrides already lost before this release cannot be recovered.
- After an update that adds a new OpenClaw version, the dashboard starts right away if a supported version is already downloaded. Get the new version from the banner on the Agents page (PERF-11).
- An agent could keep sending an older copy of its Gateway key after the key was changed, or after a backup from another agent was restored onto it: OpenClaw copies the key into a saved credential profile (`rev4a:default`) and uses that copy before the key Rev4a writes. Rev4a now tells OpenClaw to use its own key first, removes the copy from running agents (from OpenClaw 2026.9.9), and writes the agent's own key and model list again after a restore. The first sync after the update repairs existing agents, starting the OpenClaw command line once on each agent that has a copy; each removal is logged as `[rev4a] <agent>: removed the copy of the Gateway key …`. Going back to 1.45.0 drops the new `auth` field on the next sync; a copy OpenClaw makes afterwards would again take precedence.
- A new build of the OpenClaw 2026.12.3 agent image (7209169). Choose **Download new build of 2026.12.3** on the Agents page, then **Recreate** each agent marked **NEW BUILD**; until then agents keep their current image. At boot the agent reads an `openclaw.json` written in JSON5 (comments, trailing commas) as OpenClaw does, and if setting the defaults fails it retries only those still missing (IMG-5). Packages installed with `apt` no longer have files under `/proc`, `/sys`, `/dev` or `/run` saved with their repository keys, and the first boot on the new build deletes copies an older image saved in the agent's volume. Backups taken before that may still contain them (DEBT-4). Going back to 1.45.0 offers the previous build again; no data changes format.

## 1.45.0 — Lineage filters that fit any number of agents, and a recovery panel instead of a black screen

- **BUG-85** — When a page errors, the dashboard shows the message with **Retry** and **Reload page**. After an update, an open tab that fails to load part of the old build (a page, or a piece loaded later such as the terminal) reloads once on its own; it does not when the browser is offline.
- **UX-30** — Lineage puts Period first and groups agents in a single selector, with two rows of filters on phones. **Show cron** replaces **no cron**. The period picker adds **5m** and **10m**, clicking an agent node filters to that agent, and cost totals are labelled **all agents** while an agent is selected. With a single agent the selector is hidden (the graph shows that agent anyway).

## 1.44.0 — A dashboard that stays responsive: background provider sync, non-blocking crons, delete and channels, cached subscriptions

- The dashboard can accept connections as soon as it is ready after a restart or update, while the provider catalogue syncs in the background. Sync All, key saves, model toggles and scheduled price changes also wait for Docker asynchronously while the dashboard serves other requests. Model toggle requests save in arrival order, and a timed-out Docker listing is reported as unavailable. An agent in a restore or a subscription sign-in is skipped and synced again automatically once that ends (PERF-5).
- Subscription usage and model lists answer from cache while they refresh (PERF-17). A quota reading is fresh for 3 minutes and can be shown for up to 30 minutes with its age and "· refreshing", or "· update failed, retrying" after a failed refresh. Model lists are fresh for 10 minutes and reused for up to 60. **Refresh** waits for a new reading. A ChatGPT quota reading stays across Connect and Disconnect; Claude readings and model lists are read again.
- Most background polls pause while the browser tab is hidden and refresh once when you return (PERF-8). The image download banner checks every 60 s when idle. The Telegram pairing list backs off to 15 s (PERF-3c).
- The Agents list's "browser waiting" badge is cached for 2 minutes, so it can lag about 2.5 minutes behind a pairing request made inside the agent; approving or revoking in Rev4a updates it at once (PERF-18).
- Deleting an agent, cron history and cron toggles no longer block the dashboard. Delete answers 409 while another lifecycle action runs on that agent (PERF-3b). A cron call that fails on every Gateway port logs one `[cron]` warning (PERF-3a). In Channels, a paused or restarting agent now shows as not found (PERF-3c).
- The live stream can send session changes instead of the whole list; the dashboard uses it, and other clients get the same frames as before (PERF-19). The daemon reads up to 1,000 sessions per call (PERF-16).
- Two optional settings, `REV4A_SLOW_REQUEST_MS` (default 1000) and `REV4A_EVENT_LOOP_WARN_MS` (default 200), log slow API requests (at most 20 lines a minute) and event-loop stalls as `[rev4a] slow request` and `[rev4a] event loop blocked` lines (PERF-10).
- Slow Docker power commands keep actions on that agent locked (409) while Docker is still answering. A pending Start blocks new backups, and backup recovery and rebuilds wait for a pending Stop before starting the agent. If the fallback Kill also times out, Rev4a checks whether the container is stopped. Start, Stop and Restart give Docker up to 15 more seconds to reply after a command timeout. They return 504 if the result is still unconfirmed or 500 with Docker's error if it failed during that wait. A late restart is confirmed by a new container start time, and a container still restarting is not counted as running. When the command succeeds, credentials and domain routes are brought in line even if the confirming read fails, and also when it succeeds after the 504. Backup start and status can wait up to about a minute for a pending Stop, and up to about two minutes when the agent's own Start is slow, before recovery continues in the background. A Stop whose Kill also hangs can take about 75 to 90 seconds to answer: behind a reverse proxy with a 60-second timeout the page shows an error while the agent stays locked until Docker answers. A Docker command that never answers keeps the agent locked for up to 20 minutes (the 10-minute CLI limit, then up to 10 minutes watching the container state); 1.43.1 released it after about 30 seconds. Before starting an agent after a Restore, an Edit or a failed Update, Rev4a reads the container from Docker: if that read does not answer in 10 seconds, the agent stays stopped with "Docker did not answer before the start" instead of being started by name (BUG-76 and BUG-80 follow-up).
- The Agents list refreshes running session counts faster on installations with large session histories (PERF-15). Rev4a builds the new indexes once during daemon startup or the first shared database initialization: about half a second to one second per 400,000 session rows. If the build fails (for example on a full disk), Rev4a logs it, keeps working with the previous query and retries at most every 10 minutes.
- The Agents page refuses stale pin requests for deleted agents and automatically clears previously saved invisible pins on the next successful pin request. Pinning now reads the container list from Docker, so it fails while Docker is not answering; unpinning never needs Docker (BUG-77).
- **Copy tunnel link** finishes across agent panel tab switches and shows its result when you return to Access (unless the Ports list fails to reload on return). Spend alerts stay visible when you return to Resources while the list refreshes (UX-29).
- Agents search matches the primary model label on the card as well as its raw ID. Screen readers hear a consistent pin button name and receive a polite announcement with the reason the list is empty (UX-26).
- Screen readers announce the Costs and System time ranges as buttons and identify the selected range as pressed. Press Tab to move through the range buttons (UX-28).
- The agent panel explains that **Roll back** returns to the previous OpenClaw version and its pre-update data. The **Restore** help and confirmation explain that the agent keeps its current version (UX-27).
- Right after a release, the dashboard waits until npm can deliver the package before showing the update banner. If you start an update while the package is still being published, Rev4a keeps checking for about six minutes (13 checks, 30 seconds apart). If it is still missing, Rev4a says the release is still being published and leaves the installation as it was (BUG-79).

## 1.43.1 — Updates and backups survive an agent that is slow to stop

- An agent that takes longer than its stop timeout to shut down no longer fails with "cannot kill container … is not running". Update, Rollback, a manual cold backup, the backup before Recreate or Edit, and the Stop button now treat an agent that stopped on its own during the kill fallback as stopped, and carry on (BUG-80). An agent whose update failed this way was restarted and left untouched: run the Update again. A Rollback that failed this way left the agent stopped with its backup intact: run Rollback again from the same panel.

## 1.43.0 — Tabbed agent panel with live spend, Agents list search and pins, cold backups that wait on progress

- The agent detail panel now opens on an **Overview** with subscription usage, model and fallback, and items that need attention. A sticky header keeps **Open**, **Edit**, running job progress and the tab bar within reach while you scroll. The other details are grouped into five shareable tabs. The **Gateway token** form starts collapsed on desktop and phones.
- Each agent tab loads on first visit and keeps its drafts and results until you close the panel or select another agent. Background refresh pauses while the tab is hidden and runs once when you return. Actions continue across tab switches. **Overview** waits for the attention checks and lists updates separately. Today's spend combines calls recorded under the agent ID and container name.
- Agents rows show today's estimated USD spend through the Rev4a proxy and the latest running session count, including how many are sub-agents. Missing session readings or readings older than ten minutes appear as a dash. The row dims these figures if the dashboard has gone more than 60 seconds without a fresh snapshot.
- MongoDB switch-on uses a working `mongosh` 2.0 or later that you installed at `/root/.local/bin/mongosh` in the agent. Rev4a leaves it in place and shows a clear error if it is older or broken. Switch-on repairs a broken Rev4a launcher whose link points to its own mongosh package or a path inside it. Other launchers remain under your control. A failed native credential switch-on, such as MongoDB, writes a redacted reason to the server log (journal). Cloudflare switch-on reports failures in Credentials.
- The Model tab warnings describe the saved model only. Picking a proxy model in the form, before saving, no longer flags a saved ChatGPT or Claude subscription model as "not enabled".
- The Agents list now defaults to name order. The former **Exited** filter is called **Stopped** and includes every agent that is not running. Search, **Needs attention**, and server-saved sort and pins make it easier to find agents across devices.
- Updates and Recreates of large agents no longer fail when the pre-update backup takes longer than 30 minutes: Rev4a stops only when the backup makes no progress for 10 minutes (30 minutes while it measures the volume; 6 hours at most), and then stops the backup before starting the agent again.
- Manual backups and the safety backups for Update, Recreate and Restore use the same progress limits. They allow 30 minutes for measuring the volume, 10 minutes between signs of progress thereafter, and 6 hours in total. A stalled manual backup is cancelled and power recovery runs in the background. Restore extraction still has its own 30-minute limit.
- Manual backups are cancelled after a full stall window with no answer from Docker. Cleanup resumes when Docker responds.
- Cancel targets the backup displayed in the panel. If another backup has taken its place, reload the page to see it. Cancel can return HTTP 502 when helper removal or the agent restart fails. Once Docker is available, check Agents > Backups, cancel any remaining backup, then start the agent from its panel. A finished archive is kept if Cancel arrives after the helper renames it.
- On startup Rev4a cancels and logs a 1.42.0 pre-update or pre-recreate helper that is still reading the volume of an agent that already restarted. An archive from a pre-update or pre-recreate backup that hit the 30-minute limit in 1.42.0 may have been taken while the agent was running again: delete it rather than restore it.
- Finish pending backups and agent power recovery before downgrading. Rev4a 1.42.0 ignores pending restart records. Helpers created by this release carry the agent's true previous power state, including helpers created for Update, Recreate and Restore.

## 1.42.0 — Public dev ports in Domain mode, safer Domain setup, ChatGPT Connect after a token rotation

- Domain setup and its dry run refuse with guidance, before changing any Caddy or Rev4a setting, when the local Caddy admin API cannot be verified. Setup checks only the admin section of the live configuration and supports larger Caddyfiles. After an unconfirmed rollback, setup withdraws its Domain settings from `.env` only when the verified admin endpoint refuses the connection or its Unix socket is missing. A rollback restores the original `.env` and its permissions when there were no concurrent edits.
- Domain setup reloads through the Caddy admin address it verified. It refuses to proceed if the main Caddyfile changes during the locked check, preserving the operator's edit. It supports Unix admin sockets and TCP ranges that select a single port. Setup rejects scoped IPv6 addresses and an empty `CADDY_ADMIN` when the Caddyfile supplies no address. If the locally listening dashboard starts in Domain mode and Caddy's admin API is unavailable, the recovery warning gives the path and keys to edit for Direct access.
- Docker storage sizes update again on hosts with large volumes, where storage readings had stopped updating.
- The System page and agent panel show when stale Docker storage sizes were measured.
- ChatGPT Connect works again on agents whose Gateway token was rotated. The next Recreate, Edit or Update aligns the rebuilt container's token environment with the agent's token file.
- When Rev4a cannot save that a Cloudflare grant still needs revoking and Cloudflare does not confirm the revocation, the log now says to revoke it by hand.
- In Caddy Domain mode, each published dev port has a **Requires sign-in** switch in the agent panel’s **Ports** section. Ports still require Basic authentication by default. Switch sign-in off and confirm to make that port public. Both protected and public dev routes strip the `Authorization` header before proxying. In Direct (IP) mode, the panel warns when a dev port is published on a non-loopback address and is open without a password.
- Rolling back to an older release restores Basic authentication on every dev port at its next Caddy sync. The older panel shows Basic authentication for all routed dev ports. Updating again re-applies the saved public ports on the next sync.
- In Domain mode, a dev port that an older agent still publishes on a reachable address now shows "Open to anyone who can reach this address — no password." next to **Requires sign-in**: Caddy's sign-in protects only the HTTPS hostname. Recreate the agent to bind it to this host only.
- Use **Retry sign-in** in the agent's **Ports** section when sign-in is enabled for a running dev port and the live route is public or its authentication is unknown. A failed close warns that the port may still be public.
- Rev4a ignores public-port settings in non-regular files or files writable by the group or others. Those ports require sign-in after the next Caddy sync. Opening or closing a port fails with a `chmod 600` hint until you fix or move the unsafe settings file.

## 1.41.0 — Cloudflare on the Credentials page, Credentials in the mobile bar

- The mobile bottom bar now has a Credentials entry, between Gateway and Subscriptions, and spaces its six entries the same way on phones and small tablets (below 768 px) instead of bunching them in the middle from 576 px up.
- Cloudflare on the Credentials page connects once per profile. Choose permissions on Cloudflare, review the grant in Rev4a, and switch access on for each agent. Disconnect and Delete revoke Rev4a's grant and cut agent access immediately. Unavailable agents keep pending config cleanup. Cloudflare keeps its shared "Cloudflare MCP Server" dashboard entry. The card keeps pending sign-in controls through temporary status failures and shows manual revocation instructions when Cloudflare cannot confirm a revocation. Reapply reconciles restored entries and uses the configured Rev4a port.
- Before rolling back to a version without Cloudflare support, switch it off on assigned agents and disconnect the profile in Credentials. Any remaining agent MCP entries will receive HTTP 404 from the older Rev4a.

## 1.40.3 — Safer credential switch-off, runtime config survives a slow Gateway

- Switching a credential off from a Credentials page opened before another credential of the same service replaced it no longer removes that newer credential from the agent; only Rev4a's setting is cleared. An agent that already lost a credential this way is not repaired automatically: it gets the credential back at its next start, restart, update or recreate, or with Redeliver on the Credentials page.
- After a create, recreate, update or edit, Rev4a now writes its required agent settings only when they are missing, and retries them once the Gateway is ready instead of leaving them unapplied when a slow Gateway times out.

## 1.40.2 — System packages come back after a rebuild

- Rebuilding an agent no longer leaves a package it installed with apt missing, or reports it as failed, when its recorded version is older than what the image or an earlier package already installed (the version itself, or a dependency it needs at exactly that version): it is installed at the available version and shown as a version change. A package held with `apt-mark hold` is now recorded and no longer reinstalled at every restart. Takes effect for agents recreated, updated or restored on OpenClaw 2026.12.3 (image build c9b1d01); agents on older OpenClaw images keep the previous restore. Rollback: 1.40.1 pins the previous 2026.12.3 build again; the package list and status files are unchanged.

## 1.40.1 — Credentials on slow agents: no false GitHub errors, automatic retries

- A GitHub credential switched on for a busy agent is no longer reported as failed when OpenClaw applied it: Rev4a now waits up to 60 seconds for OpenClaw, and when the answer is still lost it checks that the agent holds the saved token before calling it a success (BUG-62).
- Agents that already show `failed — command output hidden` on a GitHub credential (seen after the 1.40.0 update on busy agents) are re-applied at the first start after this update, and retried later if the agent is still busy.
- A credential that failed to switch on or re-apply because the agent was slow, restarting or not ready is retried on its own: first about 3 minutes after Rev4a starts, then with growing pauses, up to 6 attempts (BUG-63). A switch-off made meanwhile always wins, and Rev4a never overrides another credential of the same service on that agent that is failing or waiting to be removed. A credential that keeps failing still shows its error; use **Redeliver**.
- Going back to 1.40.0 reads the same data. Its startup repair may retry a GitHub error that this version marked as already retried once, at each start, while the error still mentions a timeout.

## 1.40.0 — OpenClaw 2026.12.3 with GPT-6.2 on ChatGPT subscriptions, CPU limits per agent, faster agent cards

- **OpenClaw 2026.12.3** is offered as an update and for new agents. ChatGPT subscriptions can use GPT-6.2 Sol and GPT-6.2 Astra on it (its Codex client is 0.172). Claude's manual Compact reads the prompt cache instead of rewriting it, and failed Claude CLI processes are cleaned up at once. Each agent keeps its version until you update it from its panel; Roll back returns to the previous version from the pre-update backup.
- The first update to 2026.12.3 migrates the agent's data: about 2 to 3 minutes for a small agent, 10 to 15 minutes for one with a large history (Rev4a keeps waiting). It happens once per agent. An agent on 2026.12.3 uses about 1.2 GB idle (peaks around 2.3 GB); Create and Update need a limit of at least 4 GB, as for 2026.10.10. A backup taken on 2026.12.3 can be restored only on an agent running 2026.12.3: an older OpenClaw cannot read its data, and Restore says so before changing anything.
- The first start of Rev4a after this update downloads the 2026.12.3 agent image (about 1 GB) before the dashboard comes back, as with earlier new OpenClaw versions: allow a few minutes on a slow connection. Existing agents keep running meanwhile.
- Restoring a backup from an older OpenClaw onto a 2026.12.3 agent migrates its data on the first boot, like an Update: Restore now waits up to 40 minutes for it (10 minutes when the versions match) instead of stopping the agent half-way.
- Going back to Rev4a 1.39.0 after creating or updating agents on 2026.12.3: those agents keep running, but 1.39.0 does not know that version (no subscriptions, Restore or Update for them), and its rebuilds drop a CPU limit.
- The Crons page and the agent cards can show data up to about a minute old for changes made outside Rev4a (an automation the agent created or ran, a model changed in the Control UI); changes made in Rev4a show at once.
- On 2026.12.3 an automation with no channel to deliver to ends as failed instead of ok, and the heartbeat setting is replaced by OpenClaw's Automations (the existing heartbeat job is kept, disabled).
- The dashboard and agent cards share short caches for cron jobs, browser access, model configuration and Telegram status. Successful cron, browser access, Gateway catalogue and model, subscription model and Telegram changes invalidate the affected entry. System Health shows its last cron result while a refresh runs. Browser access details are read live. Changes made inside an agent are picked up after the next refresh (60 seconds for crons and 30 seconds for the other summaries, plus polling and refresh time) (PERF-7).
- Set an optional CPU limit in the create wizard or an agent's **Resources → Resources** section (FEAT-34). Rev4a applies caps live through Docker and carries them across container rebuilds, including caps set by hand. Rebuilds warn if they must reduce a cap or drop CPU affinity after a change in Docker host capacity. Removing a cap uses a rebuild. Agents without a limit stay uncapped. If you downgrade Rev4a, an older version can still run the agent but drops the CPU cap the next time it rebuilds the container.
- Agent images now build on OpenClaw versions that retired the heartbeat setting. Agents on existing images keep their current behavior (IMG-7).
- Connect on Claude no longer fails on the first install over an ordinary connection: Claude Code is now a download of about 400 MB, and the install may take up to 15 minutes instead of 5. The dialog says it can take several minutes.

## 1.39.0 — Subscription pace and warnings, Claude usage limits read without using the plan

- Subscriptions shows quota usage, resets and pace for each window. The dashboard adds a compact Subscriptions section with the same pace and an **Open** link. The states are **Reserve**, **On pace**, **Above pace**, **Runs out**, **High usage** and **Limit reached**. Both pages warn at 80% used. Verified quota samples are keyed by hashed account email and kept about 8 days (pruned on the next write) (FEAT-33).
- Claude usage reads now use the zero-token Claude Code `/usage` command with a 3-minute quota cache. A tiny Haiku call checks Anthropic terms and supplies quotas if the local command fails. **Check again** can retry sooner than an ordinary read and restores the quota view after a successful check on older Claude Code. Subscriptions shows per-model weekly limits and **What is using your plan** advice when Claude Code reports them (FEAT-32).

## 1.38.3 — A Rollback cut by a restart never starts the wrong OpenClaw version

- If a Rev4a restart interrupts Rollback, startup starts a stopped agent only when its container already runs the rollback target version. Otherwise the agent stays stopped instead of starting the newer OpenClaw on the restored data; its update shows as interrupted with **Roll back to …** (the previous version) while the pre-update backup is still listed: press it again (BUG-51).

## 1.38.2 — Rollback and Update retry the right OpenClaw version

- If Docker fails to start an agent during Update, Rollback, Edit or Recreate, Rev4a retries once on the build that was requested, never on the agent's previous image, and reports an error instead of starting another version when that build is no longer available (BUG-48). Before this fix a Rollback whose first start failed could start the newer OpenClaw on the restored data and end as "rollback failed": on such an agent, press Roll back again under **Maintenance → OpenClaw Version** while the pre-update backup is still listed.

## 1.38.1 — ChatGPT Connect on new agents, OpenClaw checks on first boot again

- ChatGPT Connect on agents created with Rev4a 1.38.0 now finds the account after sign-in, so existing agents need no action to clear the "holds no account" error (BUG-49).
- New agents run OpenClaw's own checks (`openclaw doctor --fix`) on first boot again after the host downloads the new 2026.10.10 build. Rev4a offers it as a new build, and new agents keep using the cached build until it is downloaded. Existing agents run the checks once when Update or Recreate moves them to the new build. Both take a cold backup first. Edit keeps the agent's current build (IMG-6).
- Renaming an agent, changing its ports or removing its memory limit through Edit keeps the agent's current image build.

## 1.38.0 — Agents that start in seconds, smaller agent volumes

- Loading spinners stay round: in a narrow window or modal (for example "Installing Claude Code…" in Connect Claude) the spinner next to a long label no longer squeezes into an oval. Buttons, switches, the workspace tree and Create Agent use the same spinner.
- New agents on the rebuilt OpenClaw 2026.10.10 image reach readiness faster and start with volumes about 580 MB smaller. Existing agents keep their data and settings (IMG-4).

## 1.37.0 — Create that waits for busy hosts, subscriptions without a Gateway model, mobile pages that scroll to the end

- Dashboard, Create Agent, Configuration, Costs, Credentials, Gateway, Remote Access, Subscriptions and System now scroll in the dashboard shell, with room to reach the final controls above the navigation and Wizard/PULSE launchers (UX-17).
- Removed the `atlas`, `argus`, and `prometheus` templates (UX-15). The template system still discovers template directories and copies their files at creation. Create API requests that pass a removed name in `template` receive the existing HTTP 400 “Template … not found” response. Existing agents created from these templates keep working with their copied workspace files.
- Create Agent can skip the Gateway model so you can connect a ChatGPT or Claude subscription after deployment (UX-14).
- Create waits up to 300 s for the Gateway on every host, detects exits and active restarts early, keeps a Gateway that has recovered, saves the Gateway's last output to a private file in `create-failures/` before cleanup (never to the server log), and reports host CPU saturation on Linux (BUG-47).
- Containers scrolls in the dashboard shell, with space to reach its last row above the floating buttons. On phones the update banner is tappable below the top bar, and session details can be panned while the handle still swipes the drawer closed. The Skills list scrolls through its last row across the column layout. The mobile bottom reservation follows the navigation height plus the safe inset, and desktop PULSE sits at its standard height on narrow windows (UX-16).

## 1.36.0 — Agent command output kept out of errors, saves that cannot be truncated

- Workspace saves and agent token writes no longer install a truncated file when a save is interrupted: the received byte count is checked before the new file replaces the old one, and a mismatch keeps the previous file (the Workspace page says the save did not complete). A token file truncated by an earlier release is repaired by running Save & Sync again on the Agents token (BUG-45).
- When the bundled model catalogue cannot be read (a damaged install), the per-agent Gateway provider write used by Create, Recreate, Edit and Update no longer puts an empty model list into the agent when the dashboard has not read the catalogue since it started: it fails at once and leaves the agent's provider block unchanged, as it already did after an earlier failed read. Create shows it as a provider warning; Recreate, Edit and Update log it, as before. An agent that received an empty list is repaired by the startup Sync All once the catalogue is readable again (BUG-46).
- Errors on the Credentials and Gateway pages no longer show the output of the agent commands that failed, which could quote other providers' keys from `openclaw.json` (SEC-37). A command that reports its own timeout is still shown as "command timed out", and Rev4a still checks whether the change landed before calling it failed. Errors stored by earlier releases are replaced once, at the first start, by "The last attempt failed; its details were hidden by an update": switch the credential on or off again to see the current error. If that cleanup fails, every stored error is shown in that hidden form until the next start retries it. After a rollback to an earlier release, errors that release stores are not cleaned by the next update; the next attempt replaces them.

## 1.35.0 — Config files that survive a failed write, honest Create, macOS for personal use

- A running agent's openclaw.json is no longer left half-written: model saves, Create, Telegram and Sync All write a temporary file, check its size and rename it over the old one, so a failed write keeps the previous config. On a stopped agent Sync All still copies the file, then reads it back: it restores the previous file only when the copy left it damaged, leaves a complete newer file in place (the agent was started during the sync) and reports a read-back or restore it could not complete. Container skill files are written the same way; a new one is created with mode 0600, and a skill whose SKILL.md is a symlink or not a regular file is refused instead of written through (BUG-44).
- Create keeps the new agent and shows a warning with a recovery action when post-start model configuration, runtime settings, or the Gateway provider write fails (BUG-31).
- macOS is documented for personal use (CONNECT.md → Run on macOS: no sudo, Node.js from Homebrew or nvm, Docker Desktop, no service, ports kept local on a laptop). `rev4a serve` warns when it runs as root on macOS, where the data would go to root's home and Docker Desktop is usually unreachable; it still starts.

## 1.34.0 — Safer key store, honest sign-outs, memory refusals you can act on

- Gateway never rewrites an unreadable provider-keys.json: its keys are ignored, saving answers 409 and the setup wizard shows the error on the providers step; key saves are atomic (BUG-40).
- Claude disconnect succeeds only on a proven sign-out; an unreadable sign-in state fails the job and keeps Disconnect offered (BUG-41).
- Setup logs and model-save errors never quote openclaw.json; the Agents model panel reports a save whose read-back does not match (SEC-36, BUG-42).
- The create page checks Docker memory before Create, and a refused Create or Update explains the numbers and what to do (UX-12).

## 1.33.1 — Pulse explains what it needs

- When the Gateway offers no models, PULSE explains its API key requirement and links to Gateway. Chat becomes available as soon as the catalogue offers a model.

## 1.33.0 — Use your ChatGPT or Claude subscription without any API key

- Connecting ChatGPT or Claude on Subscriptions automatically sets the first model for an agent with no primary or fallbacks. Closing the Claude dialog before it reports the connection skips this step (the agent stays in "No model"; Use Claude from its card finishes it); when the agent cannot be read right after the sign-in, the row says so with a link to the Model section.

## 1.32.1 — Public repository, token-free publishing

No change to the app. The source is now public at `github.com/Flame0510/rev4a`, with its history
cleaned of personal data (the earlier private repository is archived). Releases publish to npm through
npm Trusted Publishing and the agent image through the workflow's own token, so no publishing token is
stored anywhere. Installs update as usual.

## 1.32.0 — npm package renamed to `rev4a`, safer host startup

The package is published as `rev4a` (it was `@flame0510/project-aether`): install it with
`npm i -g rev4a`. The command, the data directory and the systemd unit do not change. An install of
the old package does not update itself to the new name: stop Rev4a, `npm uninstall -g` the old
package, then `npm i -g rev4a` and start it again (see the release notes).

- **Docker auto-install is more careful.** `rev4a serve` installs Docker only as root on Debian, Ubuntu or a derivative, and only when it finds no Docker binary, no Docker socket and no Podman. It says so in the log first. Set `REV4A_DOCKER_AUTO_INSTALL=0` in the process environment (for systemd, an `Environment=` line) to never install it.
- **Rev4a no longer stops other programs on its port.** `rev4a serve` and `rev4a restart` used to kill whatever listened on the dashboard port (`fuser -k`) on Linux. Now they stop only a Rev4a process they recorded themselves; if another program holds the port, `rev4a serve` says which and exits. A Rev4a left running by an older version is not recognised once: stop it through its own supervisor (systemd does this on `systemctl restart`). An invalid `--port` or `PORT` is refused instead of falling back to 3740.

## 1.31.0 — Next.js 16.4.6, host restore fixes

- **Next.js 16.4.6** (security: fixes one critical and four high advisories of 16.2.6). The image optimizer is off: `/_next/image` answers 404 (Rev4a never used it).
- Next.js 16.4 no longer forwards a route's own `Content-Length`: Workspace previews and downloads and provider proxy answers are sent chunked. Browsers and agents read them as before; a download no longer shows its total size in advance.
- `scripts/restore.sh` no longer hangs on macOS (bash 5.2 could block forever while checking the archive), and refuses an archive whose only `.env`-like file is, for example, `.env.backup`.
- Removed from the package: the unused `html2canvas` and `cron-parser` dependencies and the one-off maintainer scripts `scripts/check-providers.mjs` and `scripts/add-auth.cjs`.

## 1.30.3 — Gateway token rotation

On agents running OpenClaw 2026.10.x, credential switches, model sync, subscription changes and
Telegram pairing work again after rotating the Agents Gateway token. At startup, Rev4a retries
pending native credential removals and failed switch-ons that still show a token mismatch, once
the running agent's Gateway is ready and Rev4a can verify that no job owns the agent. A mismatch
switch-on is retried only when it is the sole enabled credential for its service. The existing
timeout repair still takes priority for a timed-out switch-on of the same service. If two
credentials of one service are switched on or a failure falls outside startup repair, open
**Credentials** and switch on the one to keep or select **Retry removal**. Stopped agents retry
when they next start.

## 1.30.1 — Agents token reaches stopped agents

**Agents → Gateway Token → Save & Sync** now updates every agent. Running agents restart with the new token as before; stopped agents get it on their volume and use it at their next start. Before, a stopped agent kept the old token, and because the token file on the volume wins over the container environment it kept it even after a Recreate. Busy or paused agents are listed and keep the old token until you save again. After the update, Rev4a also gives the saved token, at its first start, to every stopped agent left on an older one by the old Save & Sync (logged).

## 1.30.0 — Caddy Domain mode

On Linux, `sudo rev4a domain setup <domain>` configures a dashboard hostname and agent subdomains on the system Caddy instance.

**Create response.** `POST /api/agents/create` no longer returns the shared gateway token (`controlToken`). Nothing in Rev4a read it; a script that did should open the agent through `/api/agents/<id>/open-control-ui`.

**Approval on a subdomain.** Open's one-time link pairs a new browser with no approval (OpenClaw accepts it only when the Control UI connects with that bootstrap token). A browser that already keeps a gateway token for that agent's subdomain (from an earlier token or invite link) connects with it instead and is asked for approval once; approve it, or clear the site data for that subdomain. The invite link in Domain mode is `https://<agent>.<domain>/#token=…` and always needs approval, as before.

**Forwarded headers.** Every route to an agent removes `X-Forwarded-For`, `X-Forwarded-Proto` and `X-Forwarded-Host`: the OpenClaw gateway answers 403 `proxy_attribution_required` to any request carrying them unless `gateway.trustedProxies` is set inside the agent (seen live on 2026.10.10). The Control UI keeps its own token and device pairing; dev ports also drop the `Authorization` header Caddy checked.

Domain setup and Caddy sync require `flock` from util-linux. Avoid editing Rev4a's `.env` while `rev4a domain setup` runs.
When setup rolls back saved settings, it restores the keys that still hold the values it wrote. A failed reload restores
the generated import and the main Caddyfile before retrying the reload. On first setup, an empty managed file preserves
the import target during rollback. If the rollback reload is unconfirmed, setup keeps the Domain settings and prints manual
recovery instructions. Rev4a logs the failure and reserves the candidate's routes until it can confirm a reload.
Add `--dry-run` to preview the Caddyfile and environment changes. Setup backs up the main Caddyfile and preserves any adopted
dashboard site as comments. Restart Rev4a and Recreate running agents to use the local listen settings.
Setup reads `PORT` from the data directory's `.env`. If Rev4a runs on another port, pass it explicitly
as in `sudo PORT=8080 rev4a domain setup rev4a.example.com`.

The dashboard is at `https://<domain>`. A running agent named Atlas uses `https://atlas.<domain>` for Control UI
and `https://atlas-3001.<domain>` through `https://atlas-3009.<domain>` for its published dev ports.
Stopping or pausing the agent removes its routes on the next successful sync. Starting or resuming it restores the routes
under the same names. Newly assigned labels for agent names ending in `-3001` through `-3009` receive an `-agent` suffix before collision numbering.
The next sync corrects Control UI names previously assigned a dev-port suffix. The managed file keeps deleted labels reserved.
Recreate keeps a legacy agent's assigned hostname when its Docker container name changes. The first sync records its stable agent ID.
Delete waits up to 20 seconds for route sync. The managed Caddy file reserves its routed host ports.
Restore requests a sync as soon as the restored agent is ready.
Port allocation pauses if the managed file is unreadable or its directory lock cannot be acquired. The Create page shows the reason.
An Edit can reuse a routed host port for the same TCP container port. It refuses a shift to another container port while the old route exists.
OpenClaw token and pairing protect Control UI. Managed HTTPS dev-port names use HTTP Basic authentication as `rev4a`
with the password in `<REV4A_DATA_DIR>/domain-auth.json` unless the port is made public in the agent's **Ports** section.
Direct host-port access follows `REV4A_AGENT_PORTS_LISTEN`.
With Domain mode's local setting, Recreate republishes the ports on loopback only.
Sync replaces an invalid or incorrectly protected credential and saves it before reloading Caddy.
The dashboard session cookie is host-only.

Each agent's HTTPS Control UI can be installed as a separate app with the agent's display name.
Open the Control UI and use your browser's install action. On iOS, **Add to Home Screen** may
suggest the page title **OpenClaw Control**. Rename it to the agent's name before adding it. A browser that opened the
agent before this feature may still show "OpenClaw": its Control UI service worker keeps the old manifest
until OpenClaw is updated on that agent. Uninstall the old app and clear the site data for that
subdomain, then install again.

On **Remote access**, the **Domain mode** wizard validates the dashboard hostname as you type and lists
the A and AAAA records for that name and its wildcard. Create one record per expected public server
address. If Rev4a finds no public addresses on the host, use the server's public IP.
**Check** refreshes Domain mode status and compares the expected records with answers from the server's
DNS resolver. Copy the dry run, then run the setup command on the server. Both commands include the port, even when it is 3740,
and any non-default data directory and Caddyfile paths. They use the running settings or the saved setup values when a change is pending.
Setup saves custom Caddyfile paths for the restart, installs Caddy if needed, and backs up
and adopts the Caddyfile when changes are needed. After setup and restart, open the dashboard URL
and select **Check** to confirm status and DNS.

With Domain mode on, **Remote access** shows the HTTPS dashboard link, Caddy installation, managed
file, import, on-demand TLS ask, count of agent routes in the managed file on disk, and whether a restart is
pending. DNS is checked automatically when you open the page with Domain mode active. If the Caddy
callback points to an old Rev4a port, run the setup command again. A generated file missing either
site is marked **Incomplete**. Current setup shows **Domain (Caddy, managed by Rev4a)** when the
managed file is ready. Under **Dev-port credential**, the username
is `rev4a`. Select **Show** to fetch the password, then **Copy** or **Hide**. The password is available
once Rev4a has saved the credential for a validated dev-port configuration.

With an active managed route, **Open** on the agent card or in the panel goes directly
to the agent's HTTPS subdomain through a one-time link, with a token link as fallback.
Rev4a checks the route against the agent's current Docker publish on every Open. While the address
is being updated, the tab asks you to try again in a moment and Rev4a requests a Caddy sync.
The **Ports** section lists published TCP ports 3000–3009, their host mapping and whether a process is listening.
It loads when the panel opens, when the agent's running state or port bindings change, and on **Refresh**.
It shows managed HTTPS links in Domain mode.
Each routed dev port prompts for HTTP Basic authentication as `rev4a` unless it is made public in the agent's **Ports** section.
See **Remote access** for the password. While **Requires sign-in** is on for a running port, **Retry sign-in** appears if
the live route is public or its authentication is unknown. A dev port published on a non-loopback address warns that
direct access is open without a password, including in Domain mode.
A reachable publish outside Domain mode shows a direct link. Unreachable publishes on a running agent show an SSH tunnel command.
For an IPv6-only wildcard publish, the command forwards to `[::1]` on the server.
Dev servers must bind to `0.0.0.0` inside the container and accept the operator's domain in their Host checks.

The default model offered in **Create Agent** may change with the 1.30.0 model catalogue.

See [Domain mode setup](../CONNECT.md#caddy-domain-mode-1300) for DNS, setup and rollback steps.

## 1.29.0 — Remote access presets (NET-1a)

The dedicated **Remote access** page (`/remote-access`, Setup sidebar group next to Config) offers three choices:
**This computer only** (both listen keys `local`), **Direct (IP)** (both `all`), and
**Domain (your own proxy)** (both `local`, append missing `127.0.0.1` and `::1` to
`REV4A_TRUSTED_PROXIES`). Unset listen keys show **Default (as before)**; a mix that matches none is **Custom**. A confirmation lists
all keys and values in a compact PropertyList, with accent values and unchanged pills, then saves through Config's shared `lib/env-edit.ts` writer.
The current preset is labelled Current and disabled; Apply reads Already applied and is disabled when no values change. Preset icons are shared with the wizard; running agents use ItemList rows with keyed Recreating feedback.
No other environment lines or existing proxy entries are removed. The guide is
[Remote access](https://rev4a.app/en/docs/remote-access). Use this preset for nginx, Traefik, or Tailscale serve in front of Rev4a.
For managed Caddy setup, use the **Domain mode** section.

Only localhost, localhost., 127.0.0.1 and ::1 browser URLs can choose This computer only.
Other 127.x loopback URLs show the canonical `http://127.0.0.1:<port>` to open first.
In local mode the panel also listens on the Docker bridge address on Linux, where it is
reachable by containers on this host only.
Domain always requires the Switch acknowledgement confirming an already tested HTTPS proxy, including
on an HTTPS hostname. The modal names `127.0.0.1:<port>`, `[::1]:<port>` or the Docker host
bridge as its required target; forwarding to a LAN/public/Tailscale IP stops working.
These client-location guards prevent accidental lockout; they are UX guards, not authorization.
Direct is always available; the plain HTTP security warnings remain. A loopback browser
with the panel listening on all interfaces sees **Rev4a is also reachable from your network**
and a **Manage** link to the page. System keeps one compact mode/status row below the host charts; memory and storage remain at the top. Plain HTTP and LAN notices remain on System.

**Restart now** restarts all Rev4a services. The list then offers individual **Recreate**
buttons for running agents whose published addresses differ (including local → all).
Paused agents count as running for this purpose.
Each click takes the existing cold backup and polls its job. Its Recreating button stays visible
through backup stops and new port bindings until the job finishes. Pending trusted-proxy changes
survive a page reload by comparing saved settings with the current boot. Nothing recreates automatically.
If restart confirmation times out after 60 seconds, Retry becomes available while the previous boot identity
is retained. A later read from a new boot clears the obsolete timeout and enables Recreate.
Successful reads clear transient status errors without dismissing action failures, restoring System's LAN notice.
**Start with different ports (NET-1e, 1.29.0):** stopped agents whose bindings differ from the
Remote access setting ask before starting. **Start <agent>** offers **Move and start** (the existing
cold-backup Recreate job, followed until running), **Start as is** (retain the current bindings), and
Cancel, with a Remote access link. The panel's **Restart Container** asks too when stopped,
using the same dialog; `/restart` also enforces the choice for direct callers. Nothing recreates automatically.
If Move or Recreate fails, Rev4a tries to restart the original container only if it was running at
admission, the backup stopped it, and it still exists. If the rebuild already removed the original,
nothing is restarted. If the replacement has already started when a later step fails (for example,
the Gateway times out), it is left running and the job reports failure.
Cards and the detail panel show a warning **Ports: every interface** (or the current Control UI address)
with the title **Recreate to apply the Remote access setting**. The panel keeps its existing Recreate
confirmation next to the pill for running agents; stopped mismatches show only the pill and ask on Start.
Remote access says **N stopped agents will ask before starting**. An empty agent-port setting keeps
existing behavior without a prompt or pill; an explicit all also detects local bindings.
The comparison and rebuild skip dynamic bindings with an empty `HostPort`. Rev4a always
publishes explicit host ports.
Running Restart and Stop retain their behavior. Busy operations keep their existing refusal;
Start and Restart recheck after inspect, then check the persisted lifecycle claims in a short SQLite
transaction and run the Docker command right after it (outside the transaction, so other writers are
never blocked). A claim from another process landing in the few microseconds between the check and the
command is not excluded; before 1.29.0 Start had no such check at all. A recreate (or Move) cut off by a
Rev4a restart starts the old container again only if it was running when the job began
(`agent_recreates.was_running`).

**Upgrade safety (NET-1e):** one additive database column, `agent_recreates.was_running` (added at
startup with a guarded `ALTER TABLE … ADD COLUMN`, idempotent; NULL on older rows keeps the old
recovery behaviour). No config, environment, provider-key or volume migration.
The first read checks already-inspected bindings; no startup fleet rewrite or backup runs. Older
OpenClaw agents can still start as is, stop and open their Control UI; Move uses existing image and
backup checks. Existing stopped mismatches are covered immediately by the new prompt. Rev4a 1.28.x
can read the same data and recreate records. Before downgrading, wait for every in-progress Move
or Recreate to finish (`done` or `failed`), because 1.28.x recovery restarts the old container on
its old bindings.

Supervisor restart flags use `REV4A_DATA_DIR/data`, or `~/.config/rev4a/data` when unset, exactly like
the launcher on Linux, macOS and Windows. A systemctl timeout is logged as a failure and falls back to
the supervisor when available; a non-timeout shutdown signal alone does not request a second restart.

First run is **Welcome → Access → Providers → Agent → Ready** (four setup steps, then Ready).
Access is skippable. **Only this computer** defers both the preset write and restart to Finish,
so choosing another option or skipping cancels it without changing `.env`;
**From other devices** links to the domain/Tailscale guide and changes
nothing; **By IP for now (not secure)** changes nothing and explains the warnings. Completed
installs still land at Ready and never receive a new Access prompt. A local choice is
remembered per tab until Finish, including after a page reload. Finish uses authenticated
Config restart, so an inherited service password works; Setup keeps its `.env` password check.
When automatic restart is unavailable, Ready shows the manual-restart message and
Continue to Rev4a completes without repeatedly requesting a restart.

**Upgrade safety:** no schema, provider key, agent volume or default changes; no automatic
network edits or agent jobs on update. Startup only adds a runtime supervisor marker and
uses the existing idempotent repair to remove stale copies from plain `.env` files. Older
agents use the existing Recreate flow. Rollback to 1.28.0 understands every saved setting;
Config's restart on non-systemd installs returns to the old limitation after rollback.

## 1.28.0 pre-release fixes (FIX-128)

- Claude connections set `IS_SANDBOX=1` correctly in production builds; the existing daemon repair also fixes earlier connections.
- Port edits keep the Control UI's current listen address when `REV4A_AGENT_PORTS_LISTEN` is unset; explicit settings still win.
- Wildcard IP spellings are refused as explicit listen addresses, and wildcard Docker gateways are excluded from local listeners. Use `all` to request every interface.
- System's Remote access line distinguishes keeping each agent's address from publishing on every interface.

## Architecture

```
              Browser (directly, or through a reverse proxy of your choice)
                         │
              ┌──────────┴──────────────────┐
              │  rev4a serve                │
              │  (systemd: rev4a.service)   │
              │  server.js       :3740      │
              │  (Next.js 16 + terminal WS) │
              │  daemon.js                  │
              │  terminal-ws  :3741 (local) │
              └──────────┬──────────────────┘
                         │
                docker exec / Docker API
                         │
           ┌─────────────┴─────────────┐
    ┌──────┴──────┐             ┌──────┴──────┐
    │ agent       │     …       │ agent       │
    │ container   │             │ container   │
    │ (OpenClaw)  │             │ (OpenClaw)  │
    └─────────────┘             └─────────────┘
```

### Environment

For settings loaded from `.env`, use `/config` (UI) or edit the file directly. Before `.env` loads, `rev4a serve` reads `REV4A_DATA_DIR`, `REV4A_DOCKER_WAIT_SECONDS`, and `REV4A_DOCKER_AUTO_INSTALL` from the process environment (a shell export or a systemd `Environment=` line). `npm install` reads `REV4A_SKIP_POSTINSTALL_BUILD`. See [.env.example](../.env.example) for file settings.

| Variable | Required | Description |
|---|---|---|
| `REV4A_PASSWORD` | Yes | Login password for the dashboard |
| `REV4A_TOKEN` | Yes | Token used for programmatic API access |
| `REV4A_JWT_SECRET` | Yes | Secret used to sign session JWT tokens |
| `REV4A_API_KEY` | No | Legacy master key, still accepted by the Gateway provider endpoint (auto-generated). Agents use tokens derived from the Gateway key instead |
| `GATEWAY_TOKEN` | No | Shared token handed to agent containers |
| `REV4A_DATA_DIR` | No | Root of all persistent data (default: `~/.config/rev4a`) |
| `REV4A_DB` | No | Path to the events database (default: `<data dir>/data/events.db`) |
| `REV4A_CREDENTIALS_DB` | No | Path to the credentials vault database |
| `REV4A_ROOT` | No | Installation root, used by `rev4a update` to detect a git checkout |
| `REV4A_DOMAIN` | No | Enables domain syncing for this dashboard DNS hostname. Unset leaves domain syncing inactive |
| `REV4A_CADDY_FILE` | No | Rev4a-generated Caddy import (default `/etc/caddy/rev4a.caddy`) |
| `REV4A_CADDY_MAIN` | No | Main Caddyfile passed to setup, validation and reload (default `/etc/caddy/Caddyfile`) |
| `REV4A_LISTEN` | No | Where the panel listens (1.28.0): `all` (default, every interface), `local` (127.0.0.1, ::1 and, on Linux, the Docker host-gateway address) or one IP of this host. Read at start-up: restart Rev4a. Editable on the Config page |
| `REV4A_AGENT_PORTS_LISTEN` | No | Where agents' published ports listen (1.28.0): `all`, `local` (127.0.0.1) or one IP; unset keeps each agent's current address (new agents use every interface). Read at each create, Recreate, Update and port edit, so a change needs only a Recreate. Left empty, a Recreate or port edit keeps the address each agent already has; write `all` to move agents back to every interface. A value that is not empty, `all`, `local` or an IP is refused by the Config page; an IP this host lacks is treated as `local`, and a Recreate whose existing binding is on a missing address is refused before the old container is removed. Remote access distinguishes keeping each agent's address from publishing on every interface and shows how many running agents are still on a different address. Editable on the Config page |
| `REV4A_TIMEZONE` | No | Default dashboard time zone (IANA name), used only while none is saved in *Config > Time zone*; a saved zone wins, and with neither the server's own zone is used |
| `REV4A_FORCE_INSECURE_COOKIE` | No | No longer read since 1.28.0: the cookie follows the scheme the browser uses. Leave it in `.env` if you may roll back to 1.27; without it, 1.27 on plain HTTP by IP loops at login |
| `REV4A_AGENT_IMAGE_REGISTRY` | No | Registry repository agent images are pulled from (default: `ghcr.io/flame0510/rev4a/openclaw-agent-base`); a `localhost` registry is reached over plain HTTP |
| `REV4A_DOCKER_WAIT_SECONDS` | No | How long `rev4a serve` waits for the Docker daemon at start-up (default `90`, capped at 600) |
| `REV4A_DOCKER_AUTO_INSTALL` | No | Set to `0`, `false`, or `no` (case-insensitive) in the process environment to skip Docker auto-install |
| `REV4A_LEGACY_BACKUP_VOLUME` | No | Name of the legacy Docker volume older releases kept agent backups in (default `rev4a-backups`). Set it only when a second Rev4a (a test instance) runs on the same Docker, so it never migrates the real volume; an invalid name disables the legacy side |
| `REV4A_SLOW_REQUEST_MS` | No | An API request that takes at least this many milliseconds logs one `[rev4a] slow request` line with its method, route pattern (no ids or query string), status and duration (default `1000`; digits only; `0` turns it off). `/api/stream`, `/api/provider/v1/*` and event-stream answers are never logged. At most 20 such lines a minute, then one summary line |
| `REV4A_EVENT_LOOP_WARN_MS` | No | Logs `[rev4a] event loop blocked` when the server's event loop was delayed this many milliseconds or more (default `200`; digits only; `0` turns it off). Checked every 10 s, so at most 6 lines a minute |
| `REV4A_DEV_ORIGINS` | No | Extra comma-separated hostnames or IPs allowed to reach `next dev`; no effect on a production build |
| `REV4A_SKIP_POSTINSTALL_BUILD` | No | `1` in CI: `npm ci` then skips the post-install `next build` (the workflows build as a separate step). An installation build failure exits non-zero; startup checks `.next/BUILD_ID` before serving. Any non-empty value skips the post-install build, `0` included — leave it unset to build |

See [Alerts](#alerts-telegram) below for the Telegram alert variables.

## Agent creation

Every agent is created with:

- A host port mapping (`-p <port>:3000`) for direct access
- Control UI at `http://<host>:<port>` in direct mode or the agent's managed HTTPS hostname in [Domain mode](#1300--caddy-domain-mode), opened from the Agents page through `GET /api/agents/[id]/open-control-ui`
- The provider gateway at `http://host.docker.internal:3740/api/provider/v1`
- `gateway.controlUi.dangerouslyAllowHostHeaderOriginFallback: true`, so the Control UI opens on whatever host the agent is reached on, and pages from other origins are refused
- `--init`: Docker's tini runs as PID 1, with OpenClaw as its child, and collects orphaned processes the moment they exit. Without it `openclaw-gateway` is PID 1 and never collects them: every process a tool leaves behind (Chrome, builds, scripts) stays a zombie and counts against the container's pids limit (9 365 on the VPS) until the container cannot start anything. Measured before the fix: 1 542 zombies in one agent after four days of browsing and builds. tini forwards `docker stop`'s SIGTERM, so OpenClaw still shuts down cleanly. Set at create and in `recreateAgentContainer` (recreate, update, edit); an existing agent gets it the next time it is recreated.

The first automatically assigned host port block is 3700–3709 (or user-specified);
the gateway listens on port 3000 inside the container.

Domain and HTTPS routing (Traefik) is an external concern — operators can
configure it on top of the base setup if needed, but Rev4a does not couple
to any specific reverse proxy.

## Config persistence

When environment variables are saved via the Config page (Save & Restart):

1. The client sends only values changed since the last successful load or save.
   The data directory's `.env` (`~/.config/rev4a/.env`; the `.env` in the installation
   root is a link to it) is edited by physical line and replaced atomically, so its folder must be writable: replace the last assignment of
   an edited key and remove its earlier duplicates, append a new key, or remove all
   assignments of a stored non-empty value when cleared. Unchanged empty assignments stay intact.
   Other keys (including `GATEWAY_TOKEN`, `PORT` and operator-defined settings),
   comments, blank lines, order and line endings stay intact. An unchanged value
   retains its quoting, including when an older open tab sends the entire GET result.
   Rev4a edits `.env` automatically only when every line is blank, a comment or a one-line `KEY=value` (a quoted value closing on the same line). A file with a multi-line or unterminated quoted value, a value on the next line, text after a closing quote (including an inline comment such as `REV4A_TOKEN="t" # comment`), or a backslash immediately before a same-kind quote (including the closing quote) is ambiguous across tools: an edit from Config then answers `409` and writes nothing (edit the file by hand), and the startup repair of runtime keys is skipped with a log line. Unchanged values, including inherited multi-line ones, are never an edit. Unchanged stored values are
   compared before validation and left untouched. New values must be strings
   without CR, LF or NUL; invalid entries reject the entire
   request with `400` naming the key. Every `.env` assignment writer uses the shared
   `lib/env-file.js` validator, including `writeEnvVar()`.
   Only ENOENT (a missing file) permits an empty starting file; other read errors
   abort the write. Config returns `500` without changing the file. Submitted keys
   must have a `REV4A_` or `PROVIDER_` prefix and pass the assignment validator;
   legacy dotted keys remain valid. Runtime-only keys (`REV4A_SERVER_PID`,
   `REV4A_STARTED_AT`, `REV4A_RUNNING_VERSION`, `REV4A_TERMINAL_SECRET`,
   `REV4A_SETUP_CODE`) are omitted from GET and silently ignored on PUT. An allowed
   key absent from the file is shown from the process environment, but is written
   only if the submitted value differs from that inherited value.
   Clearing an inherited-only non-empty value returns `400` with
   "This value comes from the service environment, not .env; change it there."
   Config shows this error, keeps the edit and does not restart or save any part of the request.
2. After a file change, `sudo -n systemctl daemon-reload` is attempted; it is harmless
   where there is no systemd. A no-op save neither writes nor reloads.
3. **Save & Restart** uses `lib/rev4a-restart.ts`, shared with setup and System. After
   sending the answer, it restarts its own systemd unit or writes the supervisor's
   `.restart-flag`, reloading all services and `.env` on Linux, macOS and Windows.
   A direct `next dev` start returns 409, **Restart Rev4a by hand to apply**, without
   touching a restart flag or terminating a process.

**BUG-14 update note:** on startup, before Next.js builds or starts, `ensureEnv()`
removes assignments of the runtime-only keys left in `.env` by earlier Config
saves. The repair is idempotent and logs key names, never values. It preserves all
other lines and runs alongside the loader-key repair. Previously deleted operator
keys and comments cannot be reconstructed and are not restored. Databases, provider
key files and agent volumes are unchanged; older agents need no changes. The repair
runs only on a plain `.env` (one-line assignments; `isPlainEnvFile` in
`lib/env-file.js`) and is skipped, with a log line, otherwise. The loader-key repair
is line based on purpose: it comments matching lines even inside multiline quoted values
or after an unterminated quote. It recognizes CRLF, CR and LF, `KEY=value`, `KEY: value`
and `export` prefixes, retaining the original separators. The launcher also clears
runtime-only keys inherited from the shell or systemd's `EnvironmentFile` from
the base child environment before setting fresh per-boot credentials. The repair
creates no new configuration format, so previous releases
can read the resulting file on rollback (their Config save bug would return).

**BUG-15 update note:** hand-written `.env` values now use the same dotenv-style
reader in Config, the launcher, authentication fallbacks, password setup and
setup/restart. Unquoted `#` starts a comment; quotes protect literal `#`, outer
quotes are removed, double-quoted `\n`/`\r` are decoded, and the last assignment
wins even when empty. `export`, `KEY: value`, CRLF, CR and LF are accepted.
If your file says `REV4A_PASSWORD=abcdefgh # note`, after updating and restarting
the password is `abcdefgh`; do not type ` # note` when signing in. A session tied
to the previously interpreted password may require signing in again. Quote a
password containing a literal `#`. When `rev4a serve` builds the child environment,
non-empty file values override inherited service values. Empty file values mean
unset and preserve any non-empty inherited value, for every key. Authentication
uses that resulting environment before falling back to the file. Change inherited
values in the service environment.
The file is not rewritten by reading it. First-run password setup now replaces
empty `REV4A_JWT_SECRET` and `REV4A_TOKEN` assignments with generated secrets, keeping
non-empty ones. For installs that already completed setup with an empty secret,
`rev4a serve` fills explicit empty JWT/token assignments automatically at startup
when the file is plain and no non-empty service secret overrides them. It preserves
other settings, creates a sibling temporary file exclusively with mode `0600` and renames it over
the real target (preserving a symlinked `.env`), logs key names only, and makes no
further change on a second start. A partial or failed write leaves the original
file intact, removes only a temporary file created by that attempt, and is retried
on the next start. Failure to resolve the real path aborts the repair; a pre-existing
temporary path is left untouched and produces a warning rather than being followed
or overwritten.
An unusual/uneditable file produces a warning with manual repair guidance; a write
failure logs a warning and is retried on the next start. Existing non-empty secrets
are never rotated.
If the repair fills an empty JWT secret, everyone must log in again; existing
browser sessions cannot be verified with the new secret. Filling an empty API
token enables Bearer access with the generated token shown in Config.
Clearing a service-only value in Config now shows the error above.
Files written by Rev4a keep their existing meaning; `$` is still refused on write.
No database, provider key file or agent volume is changed, no stored-data scan
is added at startup, and older agents need no changes. Previous releases can read
the files on rollback, but their parsing inconsistencies and save defects return.

### First-run ownership (SEC-14)

Before a password exists, `/setup` asks for the setup code and a password of at least
8 characters. `rev4a serve` generates an 80-bit random code per start and prints it
with a `[SETUP]` hint in its terminal (or `journalctl -u rev4a` under systemd). It
passes the code only to `server.js`, never writes it to disk, and generates no code
for an already-configured install. Direct Next.js starts generate and log one code
on the first protected setup request instead. The password is stored so it reads back exactly: one containing `$`, or a single quote together with leading/trailing spaces, `#` or a leading quote, is refused with 400, and an existing `.env` with multi-line or ambiguous values makes setup answer 409.

All pre-setup API calls use `x-rev4a-setup-code`: password setup, agent-image reads
and downloads, setup restart, and wizard status/complete/reset. Case, dashes and
spaces do not matter. A missing/wrong code returns `403` with instructions to find
it; comparisons use the shared constant-time secret comparison. After a password
exists the code is ignored and normal cookie/bearer authentication applies; password
setup remains `409`. The final password write synchronously rechecks configuration
and uses a freshly read `.env`, so a request paused reading its body cannot replace
the owner's password. Setup and wizard clients retain the code only in per-tab
`sessionStorage` with guarded access; wizard completion clears it.

On upgrade (and at every start), the launcher comments out loader-control lines in
`.env` before anything runs Next: `NODE_OPTIONS`, `NODE_REPL_EXTERNAL_MODULE`,
`LD_PRELOAD`, `LD_LIBRARY_PATH` and all `DYLD_*` (the line stays, prefixed with
`# Disabled by Rev4a: …`). Next.js loads `.env` on its own for `next build` and for the
server, so skipping them in the launcher is not enough. It logs the key names once
(never the values) and also skips them when it reads `.env`; other operator keys are
still passed to children. After the line repair, the launcher asks Next.js's own `.env` loader (`@next/env`, in a separate process) which keys it would load from the package root: if a loader key is still there in a form the line repair cannot follow (for example the key and its `=` on different lines), Rev4a refuses to start and logs the key name with the file to fix (if that check itself cannot run, it logs a warning and starts, relying on the line repair and on `server.js` removing loader keys Next loaded). Values are written so that Next.js and Rev4a read them back exactly: a value with `#`, leading or trailing spaces or a leading quote is single-quoted; a value containing `$` is refused with 400 (Next.js expands `$VAR` in every `.env` value it loads, even single-quoted, and its server overwrites what the launcher passed, so a password with `$` would change after a restart; values already in `.env` are not touched), and so is one that cannot be represented (a single quote combined with leading/trailing spaces, `#` or a leading quote; a backslash at the end of a quoted value; a Unicode line separator). `server.js` snapshots inherited loader keys before
requiring Next, then removes newly added loader keys after `app.prepare()` so
Next's own `.env` loading cannot pass them to updater or other child processes.
Operator settings inherited from the shell or systemd are retained in both the
launcher and server (including Node memory limits). The launcher also ignores
any `REV4A_SETUP_CODE` entry in `.env`. No database, vault or agent-volume migration is
required; the `.env` repair above is idempotent. An operator who kept
`NODE_OPTIONS` in `.env` on purpose must move it to the service environment (release note). Older agents and rollback data compatibility are unchanged; rolling
back also restores the older setup and loader security behaviour.

## Components

- **Rev4a:** Next.js app serving the dashboard UI and REST API. Reads Docker state, container configs, and agent workspaces via `docker exec` and `fs` calls.
- **Traefik:** External reverse proxy (optional). Rev4a does not depend on it — operators can use any reverse proxy or none at all.
- **OpenClaw agents:** Docker containers with `AGENT_ID` label. Rev4a discovers them dynamically via `docker ps`.

---

## Pages

On **Agents**, search by display name, container name, agent ID, primary model ID or the model label shown on the card. Press `/` to focus the search and Escape in the field to clear it. **All**, **Running**, **Stopped** and **Needs attention** show fleet counts independent of the search. **Needs attention** covers missing or failing models, running agents with a **NOT READY** Gateway chip, browsers waiting for approval, an OpenClaw version no longer supported, changed port settings awaiting a recreate, and agents in the dead or restarting state.

Choose **Name** or **Status** to sort. Status shows running agents first, followed by intermediate states and then stopped agents (created, exited or dead). Click the pin button on an agent's row (between its name and Open) to move it to the top group; click it again to unpin. Pinned agents stay in the order you pinned them (the first pinned on top) in every sort mode; the other agents follow the chosen sort. Sort and pins are saved on the server for other devices. The filter is remembered per browser, and search starts empty each visit.

| Route | Description |
|---|---|
| `/` | System overview with health, sessions, current CPU / RAM / disk with a small line of the last hour for CPU and RAM (links to `/system`), and today's spend. The Lineage widget has 1h, 1d and 7d shortcuts, an agent filter and Active only (on by default). The widget remembers its filters per browser, also when you move to another page and come back. Event history filters by type and the selected agent and can load older events. Recommended actions, Runtime & cron and costs by model sit beside the history on wider layouts. Subscriptions shows provider, plan, email, quota left, reset time and pace for accounts with usage from a running agent. It refreshes every three minutes while the tab is visible and links to `/subscriptions` through **Open**. |
| `/agents` | Agent list with search, fleet filters, sorting and pins. Select an agent for a tabbed detail panel starting on **Overview**. The sticky header shows the agent identity and keeps Open and Edit available. **Gateway token** starts collapsed above the desktop split and inside the phone list. During Gateway startup the agent card shows STARTING with elapsed time and disables Open while the Gateway answers 503. After 10 minutes the card shows NOT READY and enables Open again. |
| `/containers` | All Docker containers on the host, each running one with its CPU, memory and processes now (from the daemon's container samples) and a link to its charts |
| `/costs` | What each agent spent, as its own OpenClaw priced it with the rates Rev4a syncs: today / 7 / 30 UTC days, by day, by agent, by model, the most expensive sessions, the calls that could not be priced, the DeepSeek band now, **metered at the proxy** next to **recorded by the agent**, per agent (the proxy counts every call it carries, the agent only what it recorded; the page counts the larger and marks an agent the proxy saw clearly more of), and a check against what DeepSeek and OpenRouter actually billed (read by the daemon every 5 min into `costs.db`; each agent's own figures, the ones Home's "Spent today" shows, are also in its panel, COSTS). Spent on this page is the larger of the two figures per agent, so it can be higher than Home's; calls without an agent header ("Unidentified callers") are listed but not counted in Spent. Calls made with a ChatGPT subscription (provider `openai`, or the legacy `openai-codex`) or on a Claude plan through Claude Code (provider `claude-cli`: the daemon stores an `anthropic` turn of an agent whose Claude Code rule is on under that name, from the day the rule was seen on; a daily model `anthropic` row that carries a cost above 0 is paid API spend and is never relabelled (sessions and cron runs have no cost guard and never feed Spent), and the days are closed at the last day the rule was seen on; remaining approximation: a zero-cost `anthropic` row on the day of Connect or Disconnect counts as plan usage) are covered by the plan: they are in no spend figure and each plan has its own section, **ChatGPT subscription** and **Claude subscription** (shown only when the range has some): tokens, calls and the **API value** — what the same calls would have cost at API prices (OpenClaw's price catalog, refreshed every 6 hours; OpenAI prices for the ChatGPT section, Anthropic prices for the Claude section; OpenClaw stores a Claude Code turn with cost 0, so the Claude section usually reads "no price" for the API value while its tokens and calls are shown) — by agent and by model; a model with no price shows "no price" (never $0) and the headline then says "at least"; it links to `/subscriptions` for the quota windows |
| `/system` | The host machine: CPU, memory and swap, storage per filesystem — current values and 1h / 24h / 7d / 30d history (from `metrics.db`, sampled by the daemon every 30 s); **Agents and containers**: what Docker holds on disk, and one row per container — CPU, memory, storage, processes — that opens to its own CPU / Memory / Storage charts (sampled every 60 s; a recently seen row without current statistics says "no data", and stale current figures are hidden; each agent's numbers are also in its panel, RESOURCES); and the recent alerts: the machine's CPU, memory and disks, plus a container with 1000 or more processes on two samples in a row or 90 % of Docker's memory on five (at most one alert per container and rule per hour) ; a **Memory limit** warning appears only when the running containers use 85 % or more of Docker's memory and a running agent has no limit or its limit could not be read; Recent alerts also lists `container_oom` (a process killed for lack of memory in an agent) |
| `/remote-access` | Current setup, guarded access presets, exact-edit confirmation with proxy acknowledgement, explicit restart and running-agent recreates. In Setup beside Config; System keeps a compact status row and Manage link below host charts |
| `/config` (Agent defaults) | Optional memory and CPU defaults that prefill the create wizard. Both start at **No limit**. Saved in `agent-defaults.json` through `GET` and `PUT /api/agent-defaults`. |
| `/config` (Time zone) | A *Time zone* card: the zone the dashboard shows times in (Costs, System, Crons, Context, the header clock, the live feed and the session drawer), with dates in each viewer's own format. Until one is saved it is **From REV4A_TIMEZONE (<zone>)** when that variable holds a valid zone, otherwise **Server default (<zone>)**; *Use server default* forgets a saved one. Saved on its own (`settings.json`, `GET`/`PUT /api/settings`), applies at once |
| `/wizard` | First-run setup wizard (Welcome → Access → Providers → Agent → Ready) |
| `/workspace` | File explorer with a lazy tree (one folder at a time, "Show hidden files" switch, lock badge on read-only places, `?agent=&file=&hidden=` in the URL) + editor — agent container workspaces; a banner appears when the agent changes the open file; PDF, images, SVG, audio and video open read-only; logs and files over 2 MB open on their last 256 KB (read-only, "Load earlier"); every file has a Download button; a save never overwrites a newer version from the agent without asking |
| `/lineage` | Session tree from each agent container (stopped containers are marked) through `main`, sessions, sub-agents at any depth and cron runs. Each session node shows its model and cost. Session details include OpenClaw status, model, tokens and cost ("not priced" when unknown). Click an agent node to filter to that agent or a session node to open the drawer. The toolbar starts with Period (5m · 10m · 15m · 1h · 6h · 1d · 7d · 30d · all, default 1d, remembered per browser), followed by an Agent selector grouped into Running, Stopped and Removed (hidden with a single agent unless the URL names one). **Active only** starts off and **Show cron** starts on. Phones use two filter rows and Graph, Feed and Costs tabs. Cost totals always cover all agents and say so while an agent is selected. |
| `/memory` | Context: per agent, read-only, what OpenClaw injects into the prompt (size, truncation against the caps), the `memory/` files and the Rev4a rules file; file names open in Workspace |
| `/gateway` (model rows) | Each model has a **Details** (`⋯`) action opening a modal with what is known about it: description, price and the provider it comes from, architecture and parameters (mixture of experts, layers, hidden size, attention heads, vision encoder, precision, weights on disk), reasoning modes, capabilities, benchmarks with their sources, licence and popularity. The facts come from the model's card on Hugging Face and — for the vendor's own size claim and benchmarks — from hand-curated entries that always cite a source and a date; nothing is estimated. |
| `/crons` | Scheduled cron jobs — auto-discovered from every running agent container (Docker containers with `AGENT_ID` label), on/off toggle, run history per job; agents are shown by display name |
| `/credentials` | Third-party tool credentials (GitHub, Trello, Vercel, Supabase, Notion, MongoDB, Cloudflare) — per-agent delivery through OpenClaw and profile-level OAuth for Cloudflare |
| `/subscriptions` | Subscription accounts per agent, one accordion per provider: connect an agent by device code (ChatGPT: Rev4a shows a link and a code, you enter the code on OpenAI) or by a guided sign-in (Claude, Experimental: Rev4a installs Claude Code, opens Anthropic's page and takes the code you paste), see until when each agent is connected, see the account's usage limits (5 hours and weekly, with reset times, for ChatGPT and for Claude), see the model each agent uses (read-only, with a link to the agent panel where it is chosen), disconnect. Sign-in tokens stay in the agent's volume |
| `/setup` | First-run password setup — sets `REV4A_PASSWORD` and the JWT secret before the dashboard is reachable |
| `/plugins` | Plugins of each agent, read from its container (read-only; agent selector, search, enabled filter) |
| `/skills` | Skill registry — browse/edit all skills (shared, per-agent workspace, bundled). Promote agent skills to shared with one click. Rev4a's own skills (`rev4a-*`) show "Managed by Rev4a" and are read-only. |
| `/gateway` | LLM provider keys, model catalogue and sync — see [GATEWAY.md](dev/GATEWAY.md) |
| `/config` | Environment management and server restart |
| `/login` | Authentication page |

---

## Authentication

Rev4a uses password-based login with JWT cookies.

**Env vars:**
```
REV4A_PASSWORD=***    # Login password
REV4A_TOKEN=***       # API token (sent as Authorization: Bearer; the browser uses the rev4a_token cookie)
REV4A_JWT_SECRET=***  # Secret for signing JWTs
```

**Auth flow:**
1. User visits `/login`, enters password
2. POST `/api/auth/login` validates password, returns a `rev4a_token` cookie (JWT, 7-day expiry). Wrong passwords are throttled per client address: the first 5 wrong passwords in an hour are free, and from the 6th the address is locked for 30 s, doubling with each further failure up to 15 minutes (`429` + `Retry-After`; the login page shows the wait and disables the button). While an address keeps failing, its lock stays at the level it reached; it starts again from zero after an hour without a failure. A restart of Rev4a resets the counters. The address is the socket peer, an IPv6 one reduced to its /64. `X-Forwarded-For` is trusted **only** from peers listed in `REV4A_TRUSTED_PROXIES` (comma-separated IPs or CIDRs, e.g. `192.0.2.10`; invalid entries are ignored with a warning at start-up, and a very wide range such as `0.0.0.0/0` is accepted with a warning). With the variable unset no peer is trusted, loopback included, so agent containers, LAN clients and local processes are keyed by their own address. Behind a reverse proxy, set `REV4A_TRUSTED_PROXIES` to the proxy's address (`127.0.0.1,::1` for a proxy on the same host) and make the proxy **append or overwrite** `X-Forwarded-For` with the real client address (Traefik and Caddy do by default; nginx needs `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`); the rightmost entry is then the key. Listing loopback trusts every local process. On Docker Desktop (macOS/Windows) containers reach the host from 127.0.0.1, so listing 127.0.0.1 there lets agents choose their key: prefer a proxy with its own distinct address, or accept the risk. When the proxy runs in Docker, list its own address and PIN it (a static `--ip` / `ipv4_address` on a network dedicated to the proxy and Rev4a); do not put the proxy on `rev4a-network` with the agents, because Docker assigns addresses dynamically and after a restart an agent can take the proxy's old address and be trusted. Listing a whole agent network lets any agent pick its own key. Failure mode: a proxy that is not listed, or a listed proxy that sends no `X-Forwarded-For` (a same-host one over `::1` shares `::/64`), puts every visitor under one key. While an attacker sharing the owner's key keeps trying, the owner stays locked out; after the attacker stops, one owner typo within the hour still costs up to 15 minutes (the peak rule). To recover, restart Rev4a (`sudo systemctl restart rev4a` on a systemd install, or restart `rev4a serve`).
3. All subsequent API calls use the cookie (`credentials: 'same-origin'`)
4. API-only auth: `Authorization: Bearer <REV4A_TOKEN>` (no query-string token is accepted)
5. Control UI bootstrap links should use `#token=<token>` so the browser client can import the shared secret before opening the socket

---

## Alerts (Telegram)

Rev4a can send Telegram alerts when the events database goes stale (no
recent writes — see `/api/system-health`). Implemented in `lib/alerts.ts`.

**Env vars:**
```
REV4A_ALERTS_ENABLED=false        # Master switch — no alerts sent unless "true"
REV4A_TELEGRAM_BOT_TOKEN=         # Telegram bot token
REV4A_TELEGRAM_CHAT_ID=           # Telegram chat to notify
REV4A_ALERT_COOLDOWN_MS=600000    # Minimum time between repeat alerts for the same condition
REV4A_ALERT_STALE_SECONDS=120     # How long without a DB write before the system is considered stale
REV4A_ALERT_SMOKE=false           # true enables GET /api/alerts/smoke (sends a test alert) in production
```

**Behavior:**
- If `REV4A_ALERTS_ENABLED` is not `"true"`, `maybeSendAlert` is a no-op — nothing is sent, nothing is recorded.
- If enabled but `REV4A_TELEGRAM_BOT_TOKEN` or `REV4A_TELEGRAM_CHAT_ID` is missing, alerts run in **dry-run**: state transitions are still recorded in the `alert_state` table (SQLite), but no Telegram message is sent — visible in server logs as `[alerts] dry-run`.
- Alert state (`ok` / `alerted` / `resolved`) is tracked per `alert_key` in `alert_state`, so a resolved condition sends a follow-up "✅ resolved" message instead of staying silent.
- `REV4A_ALERT_COOLDOWN_MS` prevents repeat-sending the same stale alert while the condition persists.

### Spend and loop alarms

The daemon warns when an agent burns money or tokens abnormally. The case that shaped it (2026-10-07, measured by the
proxy): a session context of ~560k tokens against a 200k window, a compaction that timed out on every Telegram
retry, 1,417 calls in 14 hours (~101 an hour, ~64k prompt tokens each, 12 errors), $6.81 spent, while OpenClaw's own
records showed 92 of those calls. **Alarms only: nothing is blocked or throttled.** One SQL pass runs after each costs
pass (every 5 min; no Docker, no network, no CLI call) in `lib/spend-alerts.js`. The spend rules read ONLY the proxy's
metering (`proxy_usage_hourly`), never the costs agents recorded, because OpenClaw does not record a failed compaction.

| Metric | Fires when |
|---|---|
| `spend.session` | a session (cron runs excluded: their `total_tokens` is a run's usage) holds 100 % or more of its model's context window (`agent_sessions.context_tokens`, from `sessions.list` `contextTokens`; 400 000 tokens when the window is unknown) and was updated in the last 6 hours. OpenClaw compacts a session before its window (it keeps a reserve of at least 20 000 tokens), so a healthy session sits at 85-90 % at most and never alarms; one past its window is a compaction that is failing (the 2026-10-07 session was at 280 %). One warning per session. It resolves only when the session is seen again (updated after the alarm) under 90 % (the share minus 10 points, at least 5 %), never because it went idle |
| `spend.loop` | in the last full hour errors + calls without usage are at least 10 and at least 50 % of the calls, with at least 1 000 000 prompt tokens |
| `spend.unusual` | the rolling last 24 hours cost (tokens for an unpriced model) is over 3x the agent's median day over its active days (at least one call) of the previous 28, and over $2 (20 000 000 tokens). With fewer than 3 active days of history only a higher floor applies, $5 (50 000 000 tokens), and at most one alarm per 24 hours; otherwise the cooldown is 6 hours. When the median cost is 0 but the median tokens are not (a model priced only lately), tokens decide. A weekly batch has 28 days to show 3 active days |
| `spend.unaccounted` | a vendor's USD balance dropped over the last two readings by more than 2x the proxy-metered cost of that provider in the window and more than $0.50. A top-up is ignored. Only USD vendors are compared (the proxy meters in USD; another currency is skipped, not converted). Never twice for the same newer reading, and no "back to normal" note (a drop that stops is not news). Alarms are counted per vendor over a rolling 7 days, not reset by a clean pass: after the 2nd, at most one per 24 hours, and the message says the key may be shared with another install |

Regular work stays silent: an office-hours orchestrator, a nightly batch, a 24/7 steady orchestrator, a watchdog cron
every 5 minutes (its day never reaches the floor) and an unpriced orchestrator are judged against their own active days.

Behaviour: one alarm per agent and rule per hour at most (6 or 24 hours for `spend.unusual`, see above); a "back to normal" note after two
clean evaluations (not for `spend.unaccounted`); the state is in `alert_state` (events.db, rows `spend:<rule>:<scope>`) and is written only after the
alarm was recorded, so a restart repeats nothing and a failed delivery sets no cooldown. **Snooze 24 h** (System ->
Recent alerts and the agent panel, under **Resources → Costs**) calls `POST /api/alerts/snooze`; a snoozed agent is evaluated but not alerted,
and the button then reads "Snoozed until <time>" from the server. Missing data never reads as zero: the proxy rules are
skipped for an hour during which the proxy paused its metering (marker file `proxy-metering-gap` next to `costs.db`; a gap in
the last 2 minutes of an hour also touches the next one) and those hours stay out of the medians; the balance rule is skipped
when the reading is older than 2 hours. Each alarm is a `system_anomaly` event with `agent`, `container` and `scope` in its
data, and a Telegram message when Telegram is configured (same variables; sender `lib/alerts-send.js`, shared with `lib/alerts.ts`).

Thresholds: `REV4A_SPEND_*` (see `.env.example`; zero, negative or malformed values fall back to the default);
`REV4A_SPEND_ALERTS=false` turns the rules off. Rule `spend.session` assumes OpenClaw's `totalTokens` is the current context
of the session, not a running total. The pass reads at most 29 days of `proxy_usage_hourly`, history only for an agent over a floor (no full scan; about 4 ms, 25 ms in the worst case, on 20 agents x 3 models x 400 days). A delivery that fails is logged and skipped for that alarm only (nothing stored, so the next pass tries again); the other rules still run.

---

## Service Management

```bash
# Start
sudo systemctl start rev4a.service

# Stop
sudo systemctl stop rev4a.service

# Restart
sudo systemctl restart rev4a.service

# Status
sudo systemctl status rev4a.service

# Logs (follow)
sudo journalctl -u rev4a -f
```

### Start-up and Docker

Before preflight, `rev4a serve` probes the dashboard port. If it is busy, the CLI
only signals processes recorded for that port in `server.pid` or `run.pid` under
`<REV4A_DATA_DIR>/data` with a matching OS start time. If the port stays occupied,
startup stops and shows listener details when available. A listener left behind by a
version that predates these records is treated as another program. On a standalone
install, stop that older Rev4a instance through its original supervisor, or use
`PORT=<n> rev4a serve` or `rev4a serve --port <n>` to choose another port.
The port must be an integer from 1 through 65535.

`rev4a serve` waits for the Docker daemon before its Docker-dependent steps, up to
`REV4A_DOCKER_WAIT_SECONDS` (default 90, capped at 600; `0` checks once without
waiting; a negative or non-numeric value means 90). It asks the daemon itself with
`docker info`, so the wait works the same on any Docker install. The variable is
read from the process environment, not from the `.env` file.

If the daemon never answers, `serve` starts anyway, skips the network and image
checks, and says so in the log. The background startup provider sync also logs
when it cannot reach the agents. Run Sync All Agents once Docker is up.

At start-up, Rev4a downloads the agent image only when no supported OpenClaw
version is downloaded yet, as on a fresh install. A host that only has a retired version starts
right away and gets the new one from the Agents page. If the pull fails, Rev4a falls
back to a local build when the Dockerfile builds that version. When a release
adds a newer version, the Agents page offers the download and existing agents
keep running on the version they have; new agents use the newest version already
downloaded. If Docker cannot list the local images at start-up, Rev4a skips the
download and says so in the log: the Agents page (or the setup wizard on a fresh
install) offers it.

### Updating Rev4a itself

**Update now** (or `rev4a update` from a shell) covers every open tab with a full-screen
"Updating Rev4a" screen: the current phase (installing, building, restarting), from → to,
elapsed time and the tail of `update.log`. It reloads on its own when the new version
answers. If the update fails it shows the error and the log with Retry, Reload and
Dismiss. On an npm install the build runs inside the "installing" phase (npm's postinstall);
"building" shows for a git checkout or a fallback build. While it runs the server refuses
every mutating API call (`503 Rev4a is updating`, the PULSE chat included); reads and the
agents' provider proxy keep working. A `rev4a update` from a shell with nothing to install
checks the registry, prints that it is up to date and does not show the screen. `rev4a update` records its phases in
`update-state.json` next to `update.log`; a state older than 30 minutes no longer counts, and
an updater that died (or a restart that has not happened after 5 minutes) turns into the
failure screen, which Dismiss closes — writes are no longer refused then. Only one update runs at a time: a second `rev4a update`
(or a second click) is refused while one is in progress. "The new version answers" means
the version the server process runs, not the `package.json` npm has already replaced. There is no automatic rollback: a failed update leaves the
previous version running when the failure came before the restart, and the error and
`update.log` say what to do. See `docs/dev/API-REFERENCE.md` (`GET /api/update-status`).

### Memory (a host that runs several agents)

`rev4a update` installs the new version and the server rebuilds Next before it comes
back (the install's postinstall build, or a startup build when none exists). That build is the memory peak
of the whole installation: with several agent Gateways resident (roughly 0.5-0.8 GB
each) a host with no swap can hit the kernel OOM killer during the update — it killed
`next-server` on a 7.7 GB VPS, which then stayed unreachable until a reboot.

Give such a host swap (4-8 GB is enough for the build) and a conservative
`vm.swappiness`:

```bash
fallocate -l 4G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
echo '/swapfile none swap sw 0 0' >> /etc/fstab
echo 'vm.swappiness=10' > /etc/sysctl.d/99-rev4a-swap.conf
```

### Systemd environment override

File: `/etc/systemd/system/rev4a.service.d/override.conf` — a drop-in for the single
`rev4a.service` unit (`systemctl edit rev4a`). It is for the variables `.env` does not
carry: `rev4a serve` reads `~/.config/rev4a/.env` itself, and a non-empty key there wins
over the same key set here (an empty `.env` value does not hide a non-empty value set
here, and neither first-run setup nor startup generates a secret the service already
provides) — so secrets such as `REV4A_PASSWORD` or `REV4A_TOKEN`
belong in `.env` (or `/config`), not in the drop-in. It is also the only place for the
variables read before `.env` is loaded (`REV4A_DATA_DIR`, `REV4A_DOCKER_WAIT_SECONDS`,
and `REV4A_DOCKER_AUTO_INSTALL`). Set `REV4A_DOCKER_AUTO_INSTALL=0` here to skip
Docker auto-install for the service.

```ini
[Service]
Environment=REV4A_DOCKER_WAIT_SECONDS=180
Environment=REV4A_DOCKER_AUTO_INSTALL=0
Environment=NODE_ENV=production
Environment=NEXT_TELEMETRY_DISABLED=1
```

---

## Build & Deploy

```bash
cd /path/to/'rev4a'

# One command (builds + starts):
rev4a serve

# Manual build:
npm run build

# Full rebuild:
rm -rf .next && npm run build

# Production systemd (after setup script):
sudo systemctl start rev4a.service
```

> **Important:** API routes (`route.ts`) are compiled at build time by Next.js. After editing any API route, a full `npm run build` is required. Restarting the server alone is not enough.

---

## Workspace API (`/api/workspace`)

The workspace feature provides a file tree explorer + editor for the agent containers' workspaces. There is no host ("Local") workspace; `REV4A_WORKSPACE_ROOT` is ignored. Full detail in [dev/WORKSPACE.md](dev/WORKSPACE.md).

### Parameters

| Method | Parameters | Description |
|---|---|---|
| `GET` | `?action=list` | List agent workspaces (running and stopped) and `dockerAvailable` |
| `GET` | `?workspace=container-<name>&tree=1` | Recursive tree of the agent's workspace |
| `GET` | `?workspace=container-<name>&path=<dir>&list=1[&hidden=1]` | One level of a folder (the page's lazy tree), up to 5,000 entries, `truncated` when more |
| `GET` | `?workspace=container-<name>&path=<file>&stat=1` | `{ path, size, mtimeMs, kind }` without reading the file |
| `GET` | `?workspace=container-<name>&path=<dir>` | List files in a directory |
| `GET` | `?workspace=container-<name>&path=<file>` | Read a text file (up to 2 MiB); answers `content`, `size`, `mtimeMs` |
| `GET` | `?workspace=container-<name>&path=<file>&tail=<bytes>` | The last bytes (default 256 KiB, max 2 MiB) of a text file of any size, with `offset`, `length`, `truncated` |
| `GET` | `?workspace=container-<name>&path=<file>&offset=<n>&length=<m>` | A byte range (max 2 MiB), cut on UTF-8 boundaries |
| `GET` | `?workspace=container-<name>&path=<file>&info=1` | `{ size, mtimeMs, kind, label? }` from the first 4 KiB (magic-number label) |
| `GET` | `?workspace=container-<name>&path=<file>&download=1` | The exact bytes of any regular file up to 50 MiB as an attachment |
| `GET` | `?workspace=container-<name>&path=<file>&raw=1` | The exact bytes of a PDF, image, SVG, audio or video file (up to 50 MiB), for the browser's own viewer |
| `PUT` | JSON `{workspace, path, content, expectedMtimeMs?}` | Write/overwrite a file (exactly `content`); with `expectedMtimeMs`, a file changed by the agent in the meantime answers 409 and is left alone. Answers `{ ok, mtimeMs }` |

The list also gives each workspace its `readOnlyPaths`. Errors are JSON `{error}` with a real status: 400 bad id or path, 403 outside the workspace root, 404 not found, 409 save conflict, 413 over 2 MiB (50 MiB in raw mode), 415 not UTF-8 text (raw mode: type not served), 423 read-only location, 502 agent not running, 503 Docker not available.

### Workspaces

| ID | Label | Type | Path |
|---|---|---|---|
| `container-<name>` | the agent's name, else `<agent_id> (<name>)` | container | `/root/.openclaw/workspace/` inside the container |

Container workspaces are discovered dynamically — any Docker container with an `AGENT_ID` label is listed.

### Implementation notes

- **Container:** `docker exec` with argv arrays (`find`, `stat`, `realpath -m`, `cat`), never a host shell; saves send the content on stdin to a constant script that writes atomically. Helpers in `lib/workspace-fs.ts`.
- **Confinement:** paths are checked against the workspace root after `..` and symlinks.
- **Subdirectory expansion:** lazy-loaded via API when the user clicks a directory in the tree
- **Binary files:** never opened as text or saved. `raw=1` serves PDF, images, SVG, audio and video to the browser's own viewer (up to 50 MiB, read-only); `download=1` gives the exact bytes of any regular file (up to 50 MiB) as an attachment; `info=1` labels a file from its first 4 KiB (SQLite database, ZIP archive, PNG...). Any other binary file shows its type and size and a Download link.

---

## Features (current)

### PULSE

PULSE is the floating assistant in the dashboard. It needs a provider API key
configured in Gateway and at least one enabled Gateway model. Agents can use
connected ChatGPT or Claude subscriptions without a Gateway key.

When Gateway offers no models, the panel keeps any existing messages, disables
the composer and shows **Open Gateway**. Once Gateway offers a model, the
composer becomes available without a page reload.

### Credentials (`/credentials`)
Store third-party service credentials and install them into agent containers.

- **SQLite storage:** `credentials.db` in the data directory. Cloudflare OAuth tokens are encrypted. The other providers store their secrets as raw JSON.
- **Provider keys** are a separate store at `<REV4A_DATA_DIR>/data/provider-keys.json`, managed from the
  Gateway UI.
- **Seven providers.** GitHub, Trello, Vercel, Supabase, Notion, MongoDB and Cloudflare. A stored token reaches an
  agent the native OpenClaw way: the token is written to the agent's OpenClaw **secret
  store** as environment entries (`SUPABASE_ACCESS_TOKEN`, `TRELLO_API_KEY` and
  `TRELLO_TOKEN`, `NOTION_API_TOKEN`) and the matching bundled skill is configured
  (`skills.entries`: a SecretRef `apiKey` for Notion, an `env` map for Trello, a plain
  switch-on for GitHub) so it turns eligible by itself. Rev4a writes no TOOLS.md row; the
  agent finds the service available from its environment and its skills. `supabase` reads
  its variable natively.
- **GitHub takes a fine-grained or a classic personal access token.** A fine-grained token
  (`github_pat_…`) is the safer choice: select only the repositories the agent needs and give
  it Contents (read, or read and write to push), plus Pull requests or Issues if the agent uses
  them (Workflows to change `.github/workflows`); GitHub adds Metadata read. A fine-grained token
  covers one owner, your account or one organization, which may have to approve it. A classic
  token (`ghp_…`) must have the `repo` and `read:org` scopes: OpenClaw checks the scopes GitHub
  reports and refuses a classic token without them; `repo` reaches every repository you can access.
  Fine-grained tokens report no scopes, so that check does not apply to them.
- **Cloudflare connects once per profile.** Add a label, select **Connect**, and open **Open Cloudflare**. Cloudflare shows Rev4a as an unverified client and offers Minimal, Read only, Full access and Advanced permission choices. The profile card shows the grant summary and lists the granted permissions. While sign-in is pending, the card offers **Open Cloudflare** or **Start again**, plus **Cancel** and, in paste-back mode, **Finish**. Cancel applies to the attempt shown on the card. If the attempt already connected, Rev4a tells you and keeps the grant. Select **Reconnect** to change the grant.
  HTTPS and loopback HTTP return to Rev4a automatically. When you reach Rev4a over plain HTTP at a non-local address, the callback page will fail to load. Copy its full address, paste it into the profile card, and select **Finish**.
  Each agent gets access through its **Switch**, with one Cloudflare profile per agent. Switching off cuts proxy access and closes open streams immediately, even when the agent is busy or unreachable. **Disconnect** and **Delete** revoke Rev4a's grant and switch off all assigned agents. Rev4a cleans up any remaining server entries when agents next start or reapply their credentials. If cleanup is pending after Delete, the disconnected profile stays available. Select **Delete** again after cleanup to finish removing it.

  Cloudflare still lists **Cloudflare MCP Server** under **My Profile → Access Management → Connected Applications**. That entry is shared by clients of the MCP server. Revoke it there if no other tool of yours uses it. If Cloudflare cannot confirm revocation, Rev4a still clears its local tokens and shows where to revoke the entry manually.

  If the key is missing or mismatched, restore `credentials.db.cloudflare-key` beside `credentials.db` from the same backup, or delete the Cloudflare profiles and connect again. If the key file has a permissions error, fix its owner or mode and keep the profiles. Rev4a tries to tighten readable keys to owner-only access. You can still switch off agent access and delete profiles while the key is unavailable.
- **MongoDB is a connection string plus a CLI.** The string (`mongodb://` or `mongodb+srv://`, checked when saved) goes into the secret store as `REV4A_MONGODB_URI`. OpenClaw's exec tool drops the usual name `MONGODB_URI`. Switch-on checks `/root/.local/bin/mongosh` first. Rev4a installs its pinned 2.13.0 when the launcher is absent or its own installation needs repair or an update. The install is about 200 MB and allows up to five minutes. Rev4a repairs its launcher if the link points to its package or a path inside it and the target is missing or unusable. Rev4a uses a launcher installed outside Rev4a if it reports a standalone version of 2.0 or later and tells you it will leave that launcher in place. If the launcher is older or broken, switch-on asks you to update or remove it before it writes any entries.

  After the launcher check, Rev4a puts the shared skill `rev4a-mongodb` in the host's shared skills directory, writes the store entry and skill entry (SecretRef `apiKey`), reloads, and asks `openclaw skills info rev4a-mongodb --json` whether the skill is eligible. If the skill is ineligible or its state cannot be read, switch-on fails and removes both entries. If the eligibility check times out, switch-on asks for a retry and leaves both entries in place. The skill is hidden from the model on agents where the credential is off. Switch-off removes both entries and keeps `mongosh` installed. Rev4a never tests the connection. The variable exists only inside commands run by OpenClaw's exec tool, and read-only access comes from the database user's built-in read role. When the credential is held, the agent row shows `mongosh <version>`, "mongosh installed outside Rev4a", or "mongosh missing — switch MongoDB off and on".
- **GitHub and Vercel are special.** OpenClaw drops `GH_TOKEN` and `GITHUB_TOKEN` (they are
  reserved environment overrides), and the Vercel CLI ignores a token-only environment (for a
  `northstar` account it forces the account default team). GitHub is delivered as OpenClaw's
  **managed GitHub identity** — a one-use handoff plus `tools.github.configure`, which keeps
  only a `tools.github.profileId` in config — and Vercel through the CLI's own `auth.json` +
  `config.json {currentTeam}`, with an accessible team discovered from the Vercel API. `config.json` is always rewritten, without `currentTeam` when no accessible team is found, so a team left by an earlier delivery never survives. A failed GitHub enable, and a switch-off, remove any `github-setup-*` handoff left in the secret store. An automatic GitHub delivery (lifecycle re-apply, retry, startup repair, a secret edit) whose token is already the agent's active managed identity is skipped, so no new profile is written; switching on and Redeliver always deliver (Rev4a compares digests; the token never enters the container for the check). A replaced or switched-off GitHub token's profile stays on the agent volume until that agent's next Gateway restart, when OpenClaw removes retired profiles (an agent restart does it); only revoking the token on GitHub revokes it at once. Credentials shows the affected agents and offers **Restart now** or **Later**. Vercel and GitHub are held to the same OpenClaw version floor as the others. Gateway CLI calls use the token from `/root/.agent-token` when present, so they keep working after a token rotation.
- **Per-agent switch.** Each credential lists the agents with a **Switch**, with Rev4a's intent stored in `credential_assignments`. One credential per provider is active
  on an agent. For stored-token providers, switching on another profile of the same provider replaces the first.
  Each row shows the switch and, when needed, **Redeliver**, **Remove** or **Retry removal**. A credential enabled in Rev4a but missing from the agent says "Not found in the agent"; an unreadable provider shows an unknown state (`?`) and Rev4a's setting. A stopped or busy agent shows a disabled switch with the reason.
  When the page cannot read the assignments (network or session error) it says so with a
  **Retry** and shows no switches, rather than showing every credential as off.
  GitHub, Supabase, Trello and Notion switches leave the agent's own CLI login files in place.
  A `Protected` mode (secret kept out of the agent) is reserved and shown disabled,
  "coming later".
- **Stored-token requirements.** OpenClaw 2026.9.0 or newer for delivery; an older agent is refused with a message and no new enabled assignment. Trello and MongoDB need **2026.9.9** or newer: Trello's bundled skill runs through `jq`, which entered the image with that release, and 2026.9.9 is the only release MongoDB was verified on, so on an older agent the switch is refused and says to update the agent.
  Stored-token assignments are re-applied whenever Rev4a creates, recreates, updates, edits, restores, rolls back, starts or restarts the
  agent; a failure is logged and kept as the assignment's error, and never blocks the
  operation. Editing a credential's secret re-delivers it to the agents it is on, two agents at a time (the declared 300 s maximum is for serverless platforms; self-hosted Rev4a does not enforce it). A
  stored-token credential switched on anywhere must be switched off before deletion. A failed delivery changes the card's status without changing its last successful delivery time; a credential never delivered shows "Never delivered".
- **Slow reloads (release note, bug16).** Config patches and secrets reloads now allow up to
  150 seconds each instead of 30, including switch-off and re-apply. If a patch times out
  but its values are already in the agent's config file, delivery continues. Otherwise the
  row says "The agent is still applying the change (OpenClaw is slow to reload); try again
  in a minute." An unconfirmed secrets reload also asks for a retry instead of showing raw
  exec output. Each GitHub setup step allows 60 seconds for the Gateway RPC and 90 seconds
  for its exec. If configure reports a failure, Rev4a checks for a new profile with the
  saved PAT. MongoDB CLI install allows up to 5 minutes. One switch can take a few minutes on a slow agent. Self-hosted
  Rev4a does not enforce the route's serverless `maxDuration`. The UI keeps the active
  row loading and sibling actions disabled until the request settles.
  Once the background startup provider sync settles, repair switches on again, through the Switch's own path, the
  enabled assignments on running agents whose error contains "timed out or was killed" or
  "exit 137", one agent at a time once its Gateway is ready, with a success/failure log per agent.
  Two such credentials of the same service on one agent are left for the user to choose. This never delays dashboard startup. A success clears the
  error, so later starts skip it. Stopped agents keep their start-time re-apply.
  Startup repair also retries enabled GitHub assignments with the previous hidden command
  error. A background timer retries transient switch-on failures up to six times when the
  agent is ready and no unresolved assignment for the same service blocks delivery.
  Token mismatches are also repaired at startup when Rev4a can verify that the running agent is free
  under its config lock. A switch-on is retried only if it is still the sole enabled profile of its
  service and still has the mismatch error. If another enabled profile of the same service was
  delivered, the retry clears the old profile's pending removal and preserves the delivered credential.
  Other failures and pending removals retain the lifecycle consistency pass and manual
  **Redeliver** / **Retry removal**. This fix changes no stored format or version
  requirements and is safe to roll back to the preceding release.
- **Failures and leftovers.** A switch-off tries every supported step; if one fails the row says "Removal failed — the token may still be on this agent" with **Retry removal**, the removal is retried when Rev4a re-applies the agent's config, and the credential cannot be deleted meanwhile. This includes a failed removal of a credential found in the agent with no prior Rev4a assignment. Rows for an agent that is stopped or busy show its display name (the container name as a small label) and a disabled switch with the reason ("Not running — start the agent to change its credentials" / "Busy: <reason> — updates by itself when it finishes", also written under the row of a running agent; the page checks again every few seconds and unlocks it without a reload); the server refuses a container write with 409, while an intent-only **Remove** can clear Rev4a's setting without touching a stopped or busy container. Re-apply runs in the background after create, recreate, update, edit, restore, rollback, start and restart once the Gateway is ready. The switch of a running agent is disabled while a job owns it. Rows for a deleted agent (**Forget**) stay listed; deleting an agent drops its rows. A row replaced by another profile of the same provider reads "replaced by <label>".
- **Release note / rollback.** Writes to one agent's `openclaw.json` (credentials, subscriptions, the Rev4a provider block, the Control UI policy, channels, model changes) are queued per agent, so two of them never run at once: they only wait for each other when several happen together. Before rolling Rev4a back below 1.17.0, switch credentials off here to remove the secret store entries and managed GitHub identity from the agent volume.
- **Codex runtime.** An agent on the ChatGPT subscription runtime gets the note "the token
  reaches only commands run through OpenClaw": environment entries do not reach the Codex
  native shell.
- **Agent panel.** **Access → Credentials** lists what is switched on for the agent. Use the Credentials page to make changes.
- **Where the token lives.** In the agent's `~/.openclaw/state/openclaw.sqlite` (unencrypted,
  on the agent volume, so it survives a recreate and is part of a cold backup), for Trello also
  as plaintext in `openclaw.json`, for Vercel in `~/.local/share/com.vercel.cli/auth.json`, and
  for GitHub inside OpenClaw's private `gh` profile under `~/.openclaw/credentials/github/`.
- **The container is the source of truth.** The stored-token switches show what each agent holds
  in the OpenClaw secret store, the managed GitHub identity or the Vercel CLI files. Live detection matches those tokens to stored credentials by
  SHA-256 hash of the token. Rev4a's own table of switched-on credentials is only its intent, used to
  re-apply after create, recreate, update, edit, restore, rollback, start and restart. Mismatches are shown plainly:
  switched on but "Not found in the agent" (with **Redeliver**), found in the agent though not switched
  on from this Rev4a (the switch shows on; switching off removes it, unless another credential of the same provider is recorded as delivered to that agent: then only Rev4a's setting is cleared and the page says so), or the agent holds another
  credential of the same provider (it says which one). While detection has not answered, the rows show
  a loading state, not "off". When the agent's credentials cannot be read (secret store locked, script cut short) the
  row says "Could not read the agent's credentials — showing Rev4a's setting" instead of claiming "Not found". After a start or restart Rev4a waits up to 10 minutes for the Gateway
  before re-applying; if it never gets ready the page shows "Gateway not ready — credentials not re-applied".

### Subscriptions (`/subscriptions`)
Use a ChatGPT Plus or Pro (Codex) subscription, or a Claude Pro/Max plan (through Claude Code), in an agent. One accordion per provider, ChatGPT first: closed each says "N of M agents connected" and the account email(s) with the plan ("Plus", "Pro"); open it lists the models the account offers (name, context) and one row per agent with its state (Connected until a date, Not connected, Stopped, Error), **Connect** / **Disconnect**. Model lists are fresh for 10 minutes and can load from the cache while Rev4a refreshes them on demand, until they reach 60 minutes old. The Claude accordion carries an **Experimental** pill and shows the usage limits of the plan (5 hours, Week and any reported per-model weekly bars). **Refresh** waits for a quota read started after the request. The agent panel's Claude line shows the 5-hour and all-model weekly limits. The Claude accordion closes with "Usage counts against your own Claude plan. Anthropic's limits assume ordinary individual use; for round-the-clock automation an API key is the safer choice." and a link to Anthropic's guide. A connected agent also shows its model read-only ("Model: gpt-5.6-sol · fallback deepseek-flash") and a link "Change in the agent panel" (`/agents?agent=<id>`).

- **Quota pace.** Each usage bar can show **Reserve**, **On pace**, **Above pace** or **Runs out**. A run-out forecast gives the estimated time before reset. From 80% used up to the limit, the pace pill always uses the warning tone. **High usage** appears when pace is early or unknown. Every full window shows **Limit reached**, including individual model windows. The forecast starts with the window's average rate and uses recent samples for the same reset when enough time has passed. Both pages show these warnings.
- **Connect** opens a dialog: "Waiting for the agent…", then a link to OpenAI and a code to enter there with the ChatGPT account (expires in 15 minutes, with a countdown; Copy button). The code is 4 characters, a dash and 5 characters (for example `LBVC-84CXA`). The dialog polls the login every 2 s and ends in "Connected as <email>" or the error with Retry; reopening it (or a second tab) on an agent whose login is running resumes it, and if the dashboard restarted meanwhile it says "The login was interrupted. Start again." with a **Start again** button. The login starts only when the agent's Gateway is ready, and an agent that is being updated, recreated, edited, restored or backed up refuses it (409). While a login is starting or waiting, the agent itself is busy for up to the 15-minute code lifetime: stop, start, restart, recreate, update, edit, model save and token rotation answer 409 or skip the agent until the login ends or is cancelled.
- **Connect on Claude** is a guided dialog with no terminal: Rev4a installs Claude Code in the agent on the first connect ("Installing Claude Code in the agent… The first time it downloads about 400 MB, which can take several minutes."), then shows two steps — "Sign in on claude.com with your Claude account." with **Open Anthropic's sign-in page** or **Copy link** to open it in another browser or device (if the clipboard is refused the link is shown to copy by hand), and "Paste the code Anthropic shows." with a code field and **Continue** ("Checking…"). The code is sent once and dropped: it is never stored in the browser, the URL, a log or a toast. States: Starting…, Checking the code with Anthropic…, Connecting the agent…, Connected (email and plan) with "Choose a Claude model in the agent panel.", or Anthropic's own failure sentence with **Start again**. Cancel (or closing the dialog while it runs) stops the login; once the code is submitted ("Checking the code with Anthropic…", "Connecting the agent…") Cancel is hidden and closing the dialog only hides it, because the job finishes on its own (connected or failed) and the row refreshes when the dialog closes. If the start request does not answer within 20 s the dialog shows the failure and also cancels any login the server may have created. A wrong code ends that login; starting again gets a new link.
- After either sign-in, Rev4a refreshes the row. An agent with no primary or fallbacks gets a model automatically using the same selection as **Set up the model**. The dialog closes and the row shows **Setting the model…**. A toast names the model after it is saved. If setup fails, the row shows the reason and **Choose in the Model section**. Claude checks for updated terms in the background after sign-in. First-model setup waits for that account check and skips the model save when Anthropic requires acceptance. A slow check can put the notice on the row after the sign-in dialog shows Connected.
- The Claude rows read their state from `claude.state`: Connected until a date (with email and plan), "Not connected" (Claude Code missing or signed out) with **Connect**, "Signed in, not in use" with **Reconnect** and **Disconnect**, or "Needs a new sign-in" with **Reconnect** and **Disconnect**. An agent whose Claude Code is signed in with an API (Console) account shows Error with the reason and **Disconnect**, which signs that account out so a Claude plan can be connected. Each async action shows its own loading state ("Connecting…", "Disconnecting…").
- The page is asynchronous: the agent rows (with their display names) appear at once and each loads its own status, the models load apart, and every row can act while the others load. **Disconnect** runs in the background (the row shows "Disconnecting…" while the rest of the page stays usable).
- **Choose a model** in Create when the catalogue offers one, use **Set up the model** for an agent without a primary, or set one manually in the agent panel's **Model** section. Setup picks `gpt-6.1-sol` for ChatGPT or the first Sonnet for Claude when available, then falls back to the first model from that provider. In the **Model** section, the primary picker and each fallback picker offer the groups "Rev4a proxy", "ChatGPT subscription" and, when the agent's Claude plan is connected, "Claude subscription" ("Loading subscription models…" shows until they arrive). Any combination is allowed. Picking a subscription model as primary while no fallback is set pre-fills the previous primary as the first fallback ("Used when the ChatGPT subscription reaches its usage limit", or the Claude wording for an `anthropic/` model), which you can remove, so the agent falls back to the Rev4a proxy by itself. **Disconnect** first reverts or clears the subscription model, signs the account out, then (ChatGPT only) stops the agent's Codex runtime (the app-server OpenClaw runs the ChatGPT models through, which would otherwise keep running after the sign-out). No restart: the agent stays up, and connecting again starts a new runtime on the first subscription turn. A Claude disconnect also removes the Claude Code runtime rule and signs out with Claude Code's own `auth logout`; the binary stays installed for the next connect. Connecting a Claude agent also sets `IS_SANDBOX=1` in the agent's Claude Code settings (`/root/.claude/settings.json`, merged, never overwritten) so manual compaction ("Compact") works as root; the daemon applies the same step to agents connected earlier, and Disconnect leaves the key in place. Connecting also switches off, on Claude runs only, the tools no agent uses there (`tools.byProvider.anthropic.deny`, written only when absent, and once at dashboard startup for agents connected earlier); this saves about 16k prompt tokens per turn, other models are unaffected, and the agent can switch a tool back on itself.
- A connected Claude agent on a supported OpenClaw version gets a **Context limit** under the Claude line in **Model**. Claude Code compacts long conversations at 300k tokens by default. Automatic updates preserve existing caps. Choose **1M (no limit)** to restore the native window on managed 1M models. Changes apply when the Claude Code chat restarts. The panel explains when the version lacks an adapter or the configuration requires a manual change.
- Choosing a Rev4a model as primary in the agent panel is an explicit choice and **replaces** a subscription primary; the agent stays connected and the subscription model can be chosen again in the agent panel.
- The usage limit is the account's: it is shared with the owner's own use of Codex. Subscription calls are not counted as spend anywhere (Home, the Costs page totals, the agent panel, the system-health high-spend check): the Costs page shows them in their own *ChatGPT subscription* (and *Claude subscription*) section with their API value, the saving the plan gives. Rev4a never gives an agent an OpenAI API key, so every `openai` call is treated as a subscription call; an operator who adds their own OpenAI key by hand would see those calls there too.
- **Claude usage limits.** The local `claude -p /usage` command uses zero plan tokens. Terms answers live in a separate in-memory register. Rev4a uses Haiku on the first read after server start, every 30 minutes after a "not required" answer and at most once per 60 s while a notice is pending. Ordinary reads with usable quotas answer while a terms check runs. Ordinary callers wait three minutes before retrying a failed probe. Haiku also supplies quotas when the local command fails. A manual quota refresh uses only probes started after the request. **Check again** sends `terms=1`, which joins any in-flight probe and can start a new one every 10 s per account. On the Subscriptions page, open **What is using your plan** under the account to see Claude Code advice when available. The estimates cover sessions on the source agent and their shares overlap.
- **Usage limits.** At the top of the accordion, one block per connected account: "<email> · <Plan>" and a meter for the 5-hour and the weekly window, each with "N% used · resets at HH:MM" (today) or "resets Thu 15 Oct, 09:45" (later), in your local time. The meter turns to a warning at 80 % and to danger at 100 %. A full account-wide window shows the fallback message until reset. Usage loads after the rows. The first ChatGPT read takes 11 to 50 s on a slow host and holds about 360 MB in the agent. Quota readings are fresh for three minutes per account. The block polls every 60 s while the page is visible and when the tab gets focus. It can show the last good reading under 30 minutes old with its age and "· refreshing" during a background refresh or "· update failed, retrying" during the three-minute retry cooldown. **Refresh** waits for a new reading and reports a failure. The next poll can still show the last good value while it is under 30 minutes old. Connect and disconnect drop the model lists, the Claude quota readings and the account-to-agent lookup (60 s); a ChatGPT quota reading stays, because the quota belongs to the account. Claude keeps the last terms answer and reads any new probe result from the account's current source.
- The agent panel's MODEL section has, under the pickers, one read-only line per connected provider. ChatGPT: "ChatGPT Plus · 5h 86% left · week 98% left" (or "Subscription: ChatGPT Plus, connected" while the usage loads or when it cannot be read; at 100 % of either window "Limit reached until <reset>: using <fallback model>"). Claude: "Subscription: Claude Pro, connected · Experimental". With no provider connected it says "Subscription: not connected — connect it on Subscriptions" (linking here). An `openai/` or `anthropic/` primary on a connected agent is healthy (it is not in the Rev4a catalogue on purpose); on an agent that is not connected to that provider the panel warns.
- **Rollback.** Disconnect **every** agent here before rolling Rev4a back to 1.14.0, and disconnect a Claude-connected agent before rolling back to a version that predates the Claude accordion (the bare `anthropic/<id>` and the Claude Code rule are understood only here; another version would not show or revert them). On 1.14.0 a subscription model may look like the Rev4a proxy model of the same name (`gpt-5.6-sol`, `-terra` and `-luna` are also catalogue models), with no warning, and any save there turns it into the paid proxy model; 1.14.0 also cannot disconnect. An `openai:` API-key profile an operator added by hand is not a ChatGPT sign-in: it is left alone and does not count as connected.
- On the agent list a subscription model reads "gpt-5.6-sol · ChatGPT" for a bare `openai/<id>` and "<id> · Claude" for a bare `anthropic/<id>` (proxy models keep their plain name, and some share it, such as `gpt-5.6-sol`), with no chip of its own; with **no** fallback it shows the "NO FALLBACK" warning, because the agent goes silent at the usage limit. Whether the agent is connected is in its panel.
- **Disconnect** asks for confirmation and names the model the agent will use. When the agent has no replacement model, the dialog says it will have no model until you connect a subscription or add an API key. Rev4a clears the subscription model before sign-out, and the Agents page shows **No model** with **Connect subscription** so you can choose what to use next. A subscription model in the `main` entry of `agents.list` is also reverted or cleared. The dialog wording is derived from the default model only: in the rare case where the `main` entry holds a different model than the default, the message can differ from what happens to that entry (known limit). Rev4a applies all needed config changes in one patch, verifies them with one read-back, then signs out under a 60 s limit inside the agent and checks that no ChatGPT profile or Claude sign-in remains ("The sign-out did not complete. Try again.").
- **Connect** is refused with 409 on an agent that is not on a supported OpenClaw version ("This agent is not on a supported OpenClaw version (2026.12.x or 2026.10.x). Update it first.") and with 503 when its status cannot be read ("Could not read this agent's subscription status: <reason>"; there is no slower fallback read). The agent is busy for a login for at most 60 s of readiness wait + 900 s of code lifetime + 60 s of tail; a login job older than that (1020 s) counts as expired, so a paused container cannot keep the agent busy forever. A second Connect over a login that just connected returns that login.
- Stopped agents are listed as "Stopped, status unknown"; an agent that is not on a supported OpenClaw version, or whose status cannot be read, shows the reason as its error, a disabled Connect and a **Retry** button that reads that agent again ("Retrying…"). A failed read has already been retried by the server (up to twice); an agent just created or recreated whose Gateway has not yet created its state database shows "the agent is still starting" rather than the unsupported-version refusal.

### Container management (`/containers`)
View all running Docker containers with:
- Name, image, status, ports, uptime
- Resource usage now (CPU share, memory, processes) for each running container, with *Charts →* to its history on `/system`
- Quick links to agent control UIs

### Agent management (`/agents`)

Select an agent to open its detail panel. The sticky header, which also holds the tab bar, shows its display and container names,
status, and OpenClaw version when known. It also offers **Edit** and, for a running agent with a
Control UI port, **Open**. An agent with no model offers **Connect subscription** in place of **Open**.
On a phone, **Back** returns to the agent list.

- **Overview** shows ChatGPT and Claude (Experimental) connections with account usage bars, the primary model and first fallback, links for issues that need attention, a separate Updates block, and the agent's state, template, image, ports and version. Overview waits for the model, browser and Gateway checks before saying nothing needs attention. Quota readings load independently and are shared by every agent on the account.
- **Model** sets the primary model and fallbacks and links to **Manage subscriptions**.
- **Access** contains Telegram channels, Browser access, ports and credentials.
- **Resources** contains Costs, Resources and System packages.
- **Maintenance** contains OpenClaw Version, Backup, Restart and Recreate.
- **Info** contains Properties, `openclaw.json`, environment details and the Danger Zone.

The address includes the selected agent and tab, for example `/agents?agent=worker&tab=maintenance`.
Each tab mounts on its first visit and stays mounted until you close the panel or select another agent. Hidden tabs pause background refresh and refresh once when shown again. Actions keep running, and drafts and outcomes stay available. Selecting another agent keeps the current tab. Links with just an agent open **Overview**. Older
`#model-section` and `setup=1` links open and scroll to **Model**.

Lists all agents (Docker containers with `AGENT_ID` label), with:
- Name, image, template, status, ports, IP
- **Spend and activity** — a dedicated line shows estimated USD for calls metered by the Rev4a proxy from midnight in the dashboard time zone. The total includes usage attributed to the agent ID and the container name. Estimates use the Rev4a price catalogue. Unpriced models and calls with no usage data contribute zero. Subscription calls and the `assistant` and `unknown` buckets are excluded. When midnight falls within a UTC hour, the total includes that entire hour's bucket. A running agent shows its running session count and running sub-agent count, or **idle** if the last reading is fresh and no sessions are running. The tooltip gives the refresh age. Sessions can lag by a few minutes. A missing reading, including agents with no session rows, or one more than ten minutes old shows a dash. The line dims when the last successful snapshot is over 60 seconds old. Stopped agents show only positive spend.
- **Start and port setting (1.29.0)** — switching on a stopped agent with different port bindings opens **Start <agent>**: Move and start (cold backup and Recreate), Start as is, or Cancel. The job shows progress and errors. A warning **Ports: every interface** (or its current Control UI address) appears on the card and in the panel, beside the existing Recreate action for a running agent. An empty setting keeps Start unchanged and shows no pill. No rebuild happens without a click.
- TG channel status chip (green = connected, hidden if not configured)
- **No model** — the card shows this pill and **Connect subscription** when the agent has no primary. The detail panel shows the same action in its notice and in place of its **Open Control UI** button; the Ports section hides its Control UI shortcut and Browser access hides the invite link (approvals stay). Channel Manager disables adding a channel and keeps existing channels visible and removable. Saving a primary from the setup dialog or the Model section restores the regular controls at once; a primary set elsewhere restores them at the next model summary read.
- **Shared gateway token** — open **Gateway token** to reach the input and **Save & Sync**. Changing the token saves it to `data/agents-token.json` and pushes it to every agent: running ones restart with it, stopped ones receive it on their volume and use it at their next start (before 1.30.1 stopped agents kept the old token, even across Recreate). Busy or paused agents are listed and keep the old token until the next save.
- **Control UI link** — the **Open** buttons go through `GET /api/agents/[id]/open-control-ui`, which redirects to the agent's published port: a one-time link on OpenClaw 9.x, the plain `#token=` link otherwise, with the token read inside the container. Local dashboards use a different cookie host: `localhost` (case-insensitive, also `localhost.`) opens on `127.0.0.1`; `::1`, `[::1]` and any `127.x.y.z` open on `localhost`, which resolves to both loopback address families. Both the page and the `gatewayUrl` fragment use that host, because cookies are shared across ports. LAN/public IPs and domains keep the dashboard host. When the dashboard is on plain HTTP on such a host, the agent's port also receives the Rev4a session cookie (cookies ignore ports), so **Open** first shows a modal (*Open the Control UI*): the risk in one paragraph, the SSH tunnel command (`ssh -L <port>:127.0.0.1:<port> user@<host>`) with Copy, **Copy tunnel link** (a link built for `localhost`, from `GET /api/agents/[id]/open-control-ui?tunnel=1`, issued only when pressed; the command reads only the port, through `?tunnel=port`), a link to the HTTPS guide, and **Cancel** / **Open anyway**. It is asked every time; nothing is remembered. On HTTPS and on loopback hosts there is no modal. The System page shows a warning card on plain HTTP and a compact **Remote access** status row linking to `/remote-access` (the dedicated page holds guarded presets, restart and individual running-agent recreates, from `GET /api/system/listen` and `/api/system/remote-access`). When an agent's port is published only on loopback (`REV4A_AGENT_PORTS_LISTEN=local`) or on an IP that is not the dashboard's own IP, and the dashboard is not on the server itself, the plain link cannot work: **Open** then shows the same modal in a variant (any protocol, https included) with *This agent's port is open only on the server itself. Use an SSH tunnel:*, the command, **Copy tunnel link**, the guide link and **no** *Open anyway*. A loopback dashboard opens directly. While the agent's Gateway is still starting the card shows a `STARTING m:ss` chip (`GET /api/agents/gateway`); while the Gateway answers 503 **Open** reads *Starting…* and is disabled. When it gives no answer at all (normal in the first seconds of a boot) the chip shows but Open stays enabled. After 10 minutes without readiness the chip reads NOT READY and Open is enabled again; a container in a restart loop reaches NOT READY too (the 10 minutes count from the first start Rev4a saw, not from each restart; they start again when Rev4a restarts). Only a real 503 disables Open; a failed, missing or unexpected readiness answer never does.
- **Agent creation wizard** — multi-step form at `/agents/create`.
- **Channel Manager** — each agent detail panel has a Channels section with Telegram configuration and pairing management. Pending requests (a sender's `/start` creates one) show an **Approve** button; approved senders show **Revoke** with a confirmation. Approved senders are OpenClaw's pairing store, not the agent config: on 2026.9.x the SQLite store, read and revoked through OpenClaw's own store functions (see [ARCHITECTURE.md](ARCHITECTURE.md)).
- **Browser access** — open the agent detail panel's **Access** tab to manage browser approvals. From OpenClaw 9.x each new browser must be approved once before the Control UI connects: the section lists requests waiting for approval (Approve / Reject) and approved browsers (Rename / Revoke), and the agent card shows a "browser waiting" badge. The **Open** buttons first ask the agent for a one-time link that pairs the browser with no approval, and open the plain token link when none can be issued (the agent is stopped, or the link fails). **Invite link** gives a link to send to someone else: their browser passes gateway auth and waits in the approval list until approved. The link carries the gateway token every agent shares; changing the agents token invalidates every link sent. All of it runs the OpenClaw CLI inside the container asynchronously.

**Control UI upgrade note (SEC-16).** A browser that paired an agent's Control UI on
`localhost:<port>` now opens it on `127.0.0.1:<port>`. The one-time link pairs it again
with no approval; the plain token link may ask for pairing approval once. The reverse
host change applies to dashboards reached on `127.x.y.z`. Existing data, configuration
and agent volumes are unchanged.

### Memory limit per agent

**The picker.** The wizard, the agent panel's Edit form and the Configuration page all use one component, `MemoryLimitPicker`: *No limit*, 1.5, 2, 3, 4, 6, 8, 12 or 16 GB (1 GB = 1024 MB; sizes above Docker's total memory are not offered when it is known), or *Custom…*, any size in GB (for example `2.5` or `2,5`, rounded to whole MB; from 0.25 to 1024 GB) shown with its exact value in MB (`= 2560 MB`). Custom is not capped by Docker's total memory: only the presets are hidden. Opened on an existing limit it selects the matching size, or Custom with that limit in GB. The API still takes MB (minimum 256 MB). Advice is version-specific: 9.3/9.9 retain a nonblocking 2 GB warning; exact 10.10 and 12.3 Create/Update require a finite cap of at least 4 GB after the bounded memory failures. Editing an existing cap remains an explicit operator choice, with the runtime advice visible. Unknown versions receive general planning advice. This is measured guidance, not a guarantee for every workload. When a limit is exceeded, Docker kills the process that uses the most memory (a memory hog inside the container was killed alone and the agent stayed up), and the agent restarts if it was the main process.

A memory limit is **always the operator's choice**: no agent gets one by itself, an update touches no existing agent, and the default is none. A Docker memory limit kills, it does not slow down: a process over the limit is killed by the kernel (and the agent restarts if it was the main one), so leave it empty for heavy workloads (headless browsers, builds) unless you know the figure.

- **Resources → Resources** in the agent panel has a *Memory limit* row: `none`, or the usage against the limit ("896 MB of 2 GB", in the warning colour from 90 %). **Edit** opens the shared *memory limit picker* (below). Saving applies the limit **live** (`docker update`, no restart); swap is always set equal to the limit, so the limit is the total the agent can use. A value below the current usage asks for confirmation first, because it kills processes at once. **Remove limit** rebuilds the container (a running agent restarts, a stopped one stays stopped, no backup, the data volume is kept) because Docker cannot lift a limit on a running container; the usual edit banner follows it.
- A rebuild (update, rollback, recreate, edit) **carries the limit over**, including one set by hand with the docker CLI; the previous Rev4a silently dropped such a limit at the next rebuild. A restore never rebuilds the container (it only stops and starts it), so the limit simply stays.
- **Upgrade and rollback note.** Going back to an older Rev4a is safe for the data, but an agent that has a limit and is rebuilt by the older version (update, recreate or edit) **loses its limit**, because the older rebuild does not carry it. Set it again after upgrading.
- When the kernel kills a process for lack of memory (with or without a limit), the daemon records a `container_oom` alert (Recent alerts on the System page, in red; at most one per container per 10 minutes, with the number of kills in between) and RESOURCES shows "Out of memory <time>: a process was killed" for 24 hours.
- While a cold backup runs, the System page lists its helper container as "Backup of <agent> (manual | before update | before recreate)" with a *backup* pill; when the job ends the row disappears instead of staying as a stopped container.
- The System page lists **Orphan agent volumes** (`agent-*-data` volumes no container uses, with size and created time) only when there are any, each with a Delete button behind a confirmation. A volume whose agent is being recreated, updated, restored, edited or backed up is left out (its container is briefly missing), and one whose agent's last recreate, update or edit did not finish is listed as kept, without Delete, because a failed recreate leaves the data only there; the delete route checks the same thing again right before removing. Any unused `agent-*-data` volume is listed, also one Rev4a did not make (for example from another tool), which is why Delete asks for confirmation. Nothing is removed automatically. A create that fails after `docker run` now removes its own container and volume; the list is for volumes left by older releases or by an agent removed outside Rev4a.
- The System page shows a warning only when the running containers' memory is at 85 % or more of Docker's total memory **and** at least one running agent has no limit or its limit could not be read, with links to those agents. The picker keeps the preset of the agent's current value visible even when it is above Docker's total.

### CPU limit per agent

Under **Resources → Resources**, **CPU limit** shows **No limit** or the cap out of the cores Docker can use. On Docker Desktop that is the number given to its virtual machine, which can be lower than the computer's. Choose **Edit** and enter a value from 0.1 to that number with up to two decimal places. Docker sets the cap live and throttles CPU usage when the container reaches it. To clear a cap, leave the field blank and choose **Apply and rebuild**. The rebuild uses the agent's current image and data volume. A running agent restarts; a stopped one stays stopped.

Update, Rollback, Recreate, Edit and Move and start carry the CPU settings forward, including CPU pins and shares configured in Docker. If the Docker host's CPU capacity decreased, the rebuild warns when it reduces a cap or drops CPU pins that refer to unavailable CPUs. Restore stops and starts the same container. CPU and memory limit rebuilds never start an agent that a rollback which did not finish (interrupted or failed) left stopped. Set an optional prefill in **Configuration → Agent defaults**.

### Agent Creation Wizard (`/agents/create`)

**Step 1 — Template.** Select **Custom Agent** under **Start from scratch**, then click **Next**. Custom is the bundled template. On first run, the agent introduces itself and works with the user to define its name, personality, tone, and boundaries. It writes SOUL.md, IDENTITY.md, and USER.md, then deletes BOOTSTRAP.md. Additional template directories appear under **Pre-built templates** when available.

**Step 2 — Config.** Enter an agent name, an optional port and optional **Memory limit** and **CPU limit** values. The pickers use the Configuration page's defaults. The wizard sends memory in MB as `memoryLimitMb` and CPU in cores as `cpuLimitCores`. The first offered model is pre-selected. Turn on **No model — I will use a subscription** to disable the picker and connect ChatGPT or Claude after deployment. Turning the switch off restores your selection. On each visit and after **Create Another**, the switch starts off with the first offered model selected. If the catalogue is empty, the wizard shows a notice and you can deploy and set up the model afterwards.

**Memory check** below the picker shows how much Docker memory the new agent needs.
It refreshes after valid limit changes and when you choose **Create Another**.
If Docker has too little memory, the breakdown shows the new agent's reservation,
what the running agents and containers account for, and what is kept free.
It suggests which agent to stop when one is enough, or
how much memory to give Docker. On Docker Desktop, it includes the settings path.
Use **Check again** after making a change. **Deploy Agent** runs a fresh check.
If it refuses for insufficient memory, the wizard returns to Config with the
latest breakdown. Update refusals also show the numbers and suggested actions.

**Step 3 — Deploy.** `POST /api/agents/create` creates the container and returns its port and model setup status. With a primary configured, the success screen offers **Open Control UI**. With no primary, **Set up the model** opens the agent panel and offers ChatGPT, Claude (Experimental), and **Use an API key**. Unsupported images use the Gateway path. The subscription flow selects a first model from the agent's account after sign-in. The API key flow shows a link back to the agent's Model section after any key is saved. Browser Access keeps device approvals visible and hides **Invite link** while the primary is unset.

**Post-creation pipeline:**
1. The container boots with the newest supported OpenClaw version downloaded here, `openclaw-agent-base:<version>`; the create answers `409` when none is — see [Agent Templates](#agent-templates) below.
2. OpenClaw gateway starts automatically with `--allow-unconfigured` and uses the default config seeded by the image.
3. Create waits up to 300 s on both native and emulated images for `/startupz` to report
   `started`. It stops early if the container has exited, is restarting, or the
   Docker CLI says it no longer exists. A running Gateway that is ready after an earlier restart is kept
   and the server logs its restart count. Before cleanup, Create saves the
   last 50 container log lines to `<REV4A_DATA>/create-failures/` (0600 files, 5 kept,
   known secrets and credential shapes masked); the server log only names the file.
   On timeout on a Linux host with a local Docker engine, the error says the host CPU
   was saturated when at least 80% of its CPU time was busy over a 1 s sample, and
   when one `docker stats` pass answers in time, names up to three of the busiest other
   containers (by agent name where they are agents).
4. Once ready, the route writes:
   - `gateway.controlUi` with the browser-origin policy (`withControlUiPolicy()` in `lib/agent-setup.ts`): the Host-header fallback on, so the Control UI is accepted from the host the browser connected to — a public IP is refused without it — while pages from other origins are refused; an `allowedOrigins: ["*"]` list and the retired `dangerouslyDisableDeviceAuth` are dropped, any other allowlist is kept. Recreate re-applies the policy. Each new browser still needs a one-time device approval
   - `agents.defaults.model` with the selected primary and fallbacks, when a model was requested.
   - the system rules hook and the shared skills directory (`withGuaranteedConfig()`).
   - `browser.noSandbox: true` when absent, on OpenClaw `2026.9.3` or newer (image version label), unless the plugin settings keep the Browser plugin from loading, so an installed Chromium can run as root. On a reused volume an unreadable or damaged defaults marker skips it, and a row the marker already records is not written again (see OpenClaw config defaults in [GATEWAY.md](dev/GATEWAY.md)). The container is the isolation boundary; set the key to `false` to opt out.
   - `agents.defaults.mediaMaxMb: 100` and, when Telegram is configured, `channels.telegram.mediaMaxMb: 50` when absent, on OpenClaw `2026.9.9` or newer, so agents can send files such as app builds (same defaults marker; see [GATEWAY.md](dev/GATEWAY.md)).
5. `rev4a serve` generates the shared Gateway key at startup when it is missing. At create, `models.providers.rev4a` goes into the same single write of `openclaw.json` as the settings above. If the key is unavailable at create, the next successful sync after it becomes available writes the block.
6. The agent's Control UI is reachable at `http://<host>:<port>#token=<gateway-token>` in direct mode. [Domain mode](#1300--caddy-domain-mode) manages a separate HTTPS hostname per agent. You can also configure your own reverse proxy to the published port.

---

## Agent persistence & lifecycle

Each agent is created with a **persistent Docker volume** `agent-<name>-data`
mounted at `/root`. This cleanly separates two planes:

- **Software → image.** OpenClaw, `gh`, `jq`, `vercel`, `supabase`, Node — all
  live in the agent image `openclaw-agent-base:<version>` (outside `/root`). A recreate
  keeps the agent's OpenClaw version; moving an agent to a newer version is a separate
  update.
- **Data → volume.** Config (`openclaw.json`), state DB (`openclaw.sqlite`),
  workspace files, and CLI credentials (`.config/gh`, `.local/share/com.vercel.cli`,
  `.supabase`, …) live in `/root` and survive container removal.

On create, template files are copied into the workspace **only if it is empty** —
a re-created agent keeps the workspace the user edited.

**Lifecycle actions** (see [API Reference](dev/API-REFERENCE.md) for endpoints):

| Action | What it does |
|---|---|
| **Backup** (Backup Now) | the agent panel's **Backup Now** button calls `POST /api/agents/[id]/cold-backup`: the agent is stopped, `/root` (excl. npm cache) is archived as `.tar.gz` in `<data>/backups`, then it starts again. `/api/agents/[id]/backup` only lists (`GET`) and deletes (`DELETE`) backup files |
| **Backup list and retention** | **Maintenance → Backup** shows the total number and size of the archives and the reason each was made. A successful OpenClaw update keeps the newest two pre-update archives for that agent across source versions. A recreate keeps the newest two pre-recreate archives when it succeeds or when it fails after a verified backup and confirmed cleanup. A failed recreate also keeps the archive it just made. The latest update's rollback archive is protected. Manual, older dated, and Restore recovery archives are kept until you delete them. Installing or restarting Rev4a does not trigger retention. Copy any archive you want to keep for good outside Rev4a's backups folder. |
| **Where backups are** | Plain files `agent-<id>-*.tar.gz` in `<data>/backups` (default `~/.config/rev4a/backups`, mode 0700; `$REV4A_DATA_DIR/backups` when set). Copy them like any file, safe while Rev4a runs: `cp ~/.config/rev4a/backups/agent-<id>-*.tar.gz /somewhere/`. A Docker prune cannot delete them. Releases before this one kept them in the Docker volume `rev4a-backups`; at the first start Rev4a moves them into the folder in the background (one verified file at a time, free space checked first; the System page shows a one-line notice while it runs or if it stopped). Until then both places are listed and usable. A second Rev4a instance on the same Docker (a test instance) must set `REV4A_LEGACY_BACKUP_VOLUME` to another volume name, or it would move the real backups into its own data dir. A value that is not a valid Docker volume name disables the legacy side altogether (no migration, no volume lookups; one line in the log): it never falls back to `rev4a-backups`. `scripts/backup.sh` leaves `backups/` out of its archive (it can be gigabytes): copy the folder separately |
| **Cold backup** | stop → archive `/root` (excl. npm cache) as `.partial` in a helper container → read the archive back → rename → start again if it was running. Other operations on the agent answer 409 meanwhile. Survives a Rev4a restart. This is what **Backup Now** runs (`POST /api/agents/[id]/cold-backup`) |
| **Update** | the agent panel’s **Maintenance → OpenClaw Version**, when a newer supported version is downloaded: wait up to 5 minutes for the existing Gateway to finish starting (the row stays `pending`, with "Waiting for the agent to finish starting…") → count transcript events and cron jobs (one unreadable cron list retry after 5 seconds) → cold pre-update backup → recreate on the new version (its data migrates one way) → wait for that version (a slow start keeps being waited for in the background, up to 40 minutes in all) → check nothing went missing. Unused agent images are removed afterwards. A failed or interrupted update that stopped before its verification (a slow start, or Rev4a restarting mid-update — never a recorded verification failure, a version mismatch or an interrupted rollback) and whose agent is later proved fine (target version, Gateway ready, baseline verification passes) is shown muted with its resolution and without Roll back; **Update history** (collapsed) lists the last 20 attempts. Before the resolution is stamped Rev4a re-applies its own config and provider block to the agent (best-effort; a failure is logged and named in the resolution text). A resolved failure of the latest update keeps a secondary **Roll back anyway…** button: its confirmation states the backup date and age and the version it returns to, says that everything the agent did since is lost, and stays disabled until the agent's name is typed. When the pre-update backup has been deleted from the Backup section, no Roll back is offered: a muted line says going back is no longer possible, and deleting that very backup first warns that it is the one the Roll back needs |
| **Rollback** | after an update: check Docker, ports and backup → stop → restore the pre-update backup → recreate on the previous version. Everything since the backup is lost, including a recreate or restore done after a failed update: the panel names that job and its date next to the failure and in the confirmation. This is the only way back: 2026.9.9 moves the OpenClaw state database from schema 16 to 19 and 2026.9.3 refuses to start on that volume (verified), so recreating on the older version without restoring the backup does not work |
| **Restore** | stop → replace `/root` with the backup (real wipe incl. dotfiles) → restart. Software/image untouched — only data goes back in time |
| **Edit** | Rename the agent, change its port range or remove its memory limit. The rebuild keeps the agent's current image build and data volume. |
| **Recreate** | auto-backup first (aborts if it fails) → rebuild on the agent's own OpenClaw version (`openclaw-agent-base:<version>`, tagged or pulled when missing) keeping the volume. The cold backup's 30 s stop is the graceful stop; exit 137 or kill fallback keeps a lease warning in the job message, including after failure/interruption and reload. An image with no version label and no version tag keeps its current image id (the version read inside the container is display-only), and the current image is kept when Docker cannot be read. Never changes version |
| **Restart** | `docker restart` with the current bindings. For a stopped agent whose ports differ from the Remote access setting, the API returns `409 ports_differ` without a port choice and the panel asks what to do. `ports: "as_is"` restarts the existing container and `ports: "move"` returns `202` and starts a Recreate job |
| **Delete** | **destructive**: removes container **+ volume + all backups**. Cannot be undone |

If Rev4a restarts during **Rollback**, **Maintenance → OpenClaw Version** shows the job as
interrupted. Startup and manual starts first verify that no rollback helper is still writing. They
can start an intact volume if Rollback stopped before modifying it, or a confirmed extraction
on the previous OpenClaw version. An incomplete extraction stays held even if the backup
is deleted. Old rollback rows without extraction evidence stay held while their backup
exists. Once that backup is gone, an old row can clear on the previous version. Use
**Roll back to …** again while the pre-update backup is still listed. With the backup gone,
restore another backup after the helper has finished writing or delete the agent. A successful
Restore records a resolution on the unfinished rollback.

If Docker fails to start the rebuilt container, Rev4a retries once on the build that was
requested (its image id when Docker reported it, otherwise the same reference), only from
local images, never on the agent's previous image; it fails without starting anything if
that build is no longer available.

**Release note (2026-11-07).** Edit, removal of a memory limit and Recreate allow a
running Gateway up to 60 seconds to shut down before removing its original container
by ID (ownership is verified). Shutdown/removal is bounded to 90 seconds; a forced
fallback is logged and retained in the job's message (`error`, even on success), with
an owner-lease warning. Other lifecycle paths retain their previous behavior. Existing
leases are never deleted by Rev4a. Config inspection masks secret-named keys and
credential locations: channel accounts/service accounts, provider keys and all headers,
all environment values, skill API keys, credentials and auth profiles, including arrays.
Invalid JSON or a non-object root returns an error without the raw content. After
Connect, loading accounts are retried every 5 seconds for up to 3 minutes, including an
in-flight request/body deadline. Available models remain usable while another account
loads; after the deadline the page explains how to retry.

These changes do not migrate or rewrite existing databases, config, environment files,
provider keys or agent volumes. There is no startup scan or added startup delay. Older
agents use the same Docker stop signal and remain manageable. Rolling Rev4a back can
read the same data; it restores the earlier shutdown and config-inspection behaviour.

Version migrations after an image update are handled by the entrypoint (see
[Entrypoint behavior](#agent-templates)), not by `openclaw update` — updating an
agent means rebuilding the image + Recreate, never `update` inside the container.

---

## Agent Templates

### Base Image (`openclaw-agent-base:<version>`)

**Dockerfile:** `agent-templates/base-image/Dockerfile`

**Versions.** Images are kept locally per OpenClaw version, `openclaw-agent-base:<version>`;
`:latest` is not used. The versions this release supports, newest first, and the model
`input` list for each, are in `lib/agent-versions.json`, read by the server and the
`rev4a` CLI. An agent on an older, **retired** version keeps working: it is listed, started, stopped, recreated and can be
updated, and an update from it can be rolled back. New agents and downloads never use that version, and the panel
says **OpenClaw version no longer supported**. The Agents page banner offers the newest supported version the registry
publishes (`ghcr.io/flame0510/rev4a/openclaw-agent-base`, or `REV4A_AGENT_IMAGE_REGISTRY`);
downloading touches no agent. Create uses the newest supported version downloaded; recreate
keeps the agent's version, and moves it to the build this release pins for that version: the
version is read from the image label even when the image lost every tag, so a recreate of a
stopped agent on an untagged image still lands on `openclaw-agent-base:<version>`. An agent card shows **UPDATE AVAILABLE** when a newer supported
version is downloaded, else **NEW BUILD** when the pinned build of the agent's version is downloaded
and the agent runs another image; the agent panel's RECREATE section then shows a yellow note above its
**Recreate Container** button (a cold backup first). At every start Rev4a gives each agent image
that has no `openclaw-agent-base:` tag but a version label the identity tag
`openclaw-agent-base:<version>-rev.<12 hex of the image id>` (best effort, idempotent, nothing is removed), so
the image is listed and retention can remove it once unused.

**Image revisions.** A rebuild of a version keeps its `<version>` tag, so an entry in
`lib/agent-versions.json` may pin `imageRevision` (a short sha): the registry's immutable
`<version>-<sha>` tag. The download then pulls that tag and tags it locally
`openclaw-agent-base:<version>` and `openclaw-agent-base:<version>-rev.<sha>`; the local
`<version>` image is that revision when the same image id also carries the `-rev.<sha>`
tag (`-rev.` keeps an all-digit sha from parsing as part of a version). A local image
without the tag, or with another revision, is *outdated*: the banner offers the new build.
Agents keep the image they run; an agent moves to the new build only when it is created or
recreated (Update moves an agent to a newer OpenClaw version, not to a new build of the same one). No pin, or `REV4A_AGENT_IMAGE_REGISTRY` set, means the
version alone decides, as before. A locally built fallback image carries no revision tag.

If the pinned build cannot be downloaded: when the version already exists locally the
download fails with "The pinned build <version>-<sha> could not be downloaded: <error>",
no local build is attempted and no tag moves, so the existing image stays. When the version
is missing locally, the local build fallback still runs so the install works; its outcome
says it was built locally because the pinned build could not be downloaded, and the status
stays *outdated*. When a pinned download replaces a different image under `<version>`,
the previous image is first tagged `<version>-rev.<first 12 hex chars of its image id>` (if
it has no `-rev.` tag), so it stays listed; retention removes it once no container uses it.
An image with several `-rev.` tags is *current* when any of them is the pinned revision.

Built from `node:24-bookworm-slim`, includes:
- OpenClaw, pinned by the `OPENCLAW_VERSION` build argument and recorded as the
  `org.opencontainers.image.version` label
- `gh`, `jq`, `vercel`, `supabase`
- Plugins under `/opt/openclaw-plugins`, outside the agent volume and pinned to the same
  OpenClaw release: DuckDuckGo web search
- `openssl` (for local token generation)
- Durable apt installs: `rev4a-apt` (as `/usr/local/sbin/apt-get` and `apt`) and `rev4a-packages-restore`, see below
- `/root/.local/bin` on `PATH`, after the system directories
- Custom entrypoint `/agent-entrypoint.sh`

See also [agent-templates/README.md](../agent-templates/README.md).

Docker copies the image's `/root` into an empty agent volume.
The image removes the npm cache in the install layers and seeds `openclaw.json`
with the defaults below. Doctor runs on the first boot of each new volume to
initialize per-agent state, including the shared auth-store setting, and disable
bundled skills with missing dependencies. Volumes created with Rev4a 1.38.0
or earlier also run doctor once when they first boot on the new image, even if
their existing `.last-version` matches.

**Entrypoint behavior:**
- Resolves the auth token (file > env > local random)
- **First-boot checks and migrations:** if `/root/.openclaw/.rev4a-doctor-version` is missing or its
  full version string differs from the running OpenClaw, runs
  `openclaw doctor --fix --non-interactive` **before** starting the gateway. `--fix` is
  required for the OpenClaw 9.x and later database migrations, which run with the
  gateway stopped. After doctor succeeds, the entrypoint records the full version in
  `.last-version` for older images and in `.rev4a-doctor-version` for subsequent
  boots. Doctor and marker-write failures are logged and retried on the next boot.
  The gateway still starts.
- **Image defaults** are seeded at build time and filled in where missing before
  the gateway starts:
  - the image's plugin directories in `plugins.load.paths`
  - `tools.web.search.provider: "duckduckgo"` when no provider is set
  - `agents.defaults.heartbeat.every: "0m"` when unset, only on images whose OpenClaw
    accepts the setting. Each heartbeat tick calls the model, so the cadence is opt-in.
  - `agents.defaults.compaction.maxActiveTranscriptBytes: "20mb"` when unset. Up to OpenClaw
    2026.12.3 the built-in runtime compacts before the active transcript grows past that, so a
    long-lived session cannot keep inflating memory and cost. From 2026.12.10 the key only bounds
    the history seeded into a runtime that starts a fresh thread from OpenClaw history, such as the
    Codex app-server
  - `agents.defaults.contextPruning` set to `{mode: "cache-ttl", ttl: "1h"}` when `mode` is
    unset: old tool results are trimmed from the in-memory context before each request. The
    patch sets both `mode` and `ttl` (other `contextPruning` keys are kept: `openclaw config
    patch` merges objects), so a `ttl` set without a `mode` is replaced by `1h`

  The build patches heartbeat separately and writes `/opt/rev4a-image/heartbeat-config`
  only if OpenClaw accepts it. The entrypoint checks this marker outside the agent
  volume before adding the legacy default. On upgrades to OpenClaw 2026.11.5 and
  later, doctor migrates the legacy heartbeat setting to an Automations job, keeping
  a disabled heartbeat disabled. Fresh agents on those versions start without a heartbeat job.

  Any other explicit value, such as a heartbeat turned on for one agent, is never overwritten.
  One Node process checks the config. The entrypoint first patches a missing plugin path
  so OpenClaw can validate the provider. It sends the other missing defaults in one
  `openclaw config patch` call and retries each one separately if OpenClaw refuses the
  combined patch. It logs the outcome per default. If `openclaw.json` cannot be read as
  JSON, the entrypoint skips the defaults and logs why.
- **Durable apt installs**, in the background just before the gateway (it never waits for
  apt): `rev4a-packages-restore` puts back the apt sources and keyrings saved under
  `/root/.rev4a/apt/` and checks `/root/.rev4a/packages.txt` against dpkg. A recreate,
  an OpenClaw update or a restore starts from a fresh container layer. A restart keeps
  the layer, so packages still installed (at any version, held or not) need no work. Before each
  install, the script checks dpkg again in case an earlier install pulled in the package.
  It counts a missing package that an earlier install pulled in, at the recorded version or
  newer, as restored and reports any difference as a version change. An installed package
  (at any version) is never upgraded or downgraded by the restore. If a package still needs installing, it runs `apt-get update`
  once, then tries `name=version` with the real `apt-get`. If the recorded version is
  unavailable or apt refuses it because it would downgrade installed packages, it retries
  with the bare `name`; the same happens when it needs a dependency at exactly its own
  version and apt keeps the newer one already installed. Lock and network errors, and any
  other dependency problem, do not trigger the bare-name retry; apt exiting 0 while dpkg
  still lacks the package counts as failed. If apt
  fails and dpkg still has no installed version at or above the recorded one, the package
  is reported as failed. The whole restore is bounded to 15 minutes.
  `rev4a-apt` owns the recorded list and stands in for `apt-get` and `apt`. After a
  successful `install` it records the packages named on the
  command line (not dependencies; not simulations or local `.deb` files) with their installed
  version, and saves the apt sources and keyrings that are not part of the image, plus the key files they name with `signed-by` / `Signed-By:` (absolute files outside `/root`; restored never overwriting); a
  successful `remove` or `purge` drops the entry. A recording failure is one stderr line and
  never changes the exit code. The result is `/root/.rev4a/packages-status.json`
  (`state`: `running` while it works, then `ok`, `partial`, `failed` or `nothing-to-do`; `restored`, `versionChanged`,
  `failed`). Existing recorded lists work on the new 2026.12.3 image build. Agents from
  images that predate `rev4a-apt` start recording after they first rebuild onto an image
  with the recorder. Packages installed before the recorder existed are lost at that recreate, as before;
  offline, the restore reports the packages `failed` and a later boot retries the ones still
  missing. A rollback to a build with durable apt uses the same files and the older restore
  behavior; an image older than the recorder leaves the list on the volume unused.
  Tools installed other than with apt (`npm -g`, `pip`, a binary) must live under `/root`
  (`/root/.local/bin` is on `PATH`); the agent rules say so.
- **System packages (panel and alert)**: the agent panel lists **System packages** in the **Resources** tab: the list `rev4a-apt` recorded (name, version) and the last restore (a pill: *Restored*, *Nothing to restore*, *Restoring…*, *Partly restored* or *Failed*; how long ago; the packages reinstalled; those that came back at another version; each failed package with its error). It polls every 10 s while a restore runs, every 60 s otherwise. An agent whose image predates the recorder shows "This agent's image does not record system packages. Update the agent to get it."; a stopped one "Start the agent to see its system packages."; a paused or restarting one says so; a failed read says "Could not read the agent's packages" (never "not supported"). A `running` status older than 20 min is shown as "The last restore did not finish", and a failed entry named `*` (the restore script reporting that the run itself timed out) as "The restore did not finish: <error>", not as a package Read-only. The daemon also reads the status of every running agent 60 s after start and every 10 min, and records one `packages_failed` alert (Recent alerts on the System page, in red) per failed or partial restore run; a status older than 24 h before the daemon's start is not alerted. Recreate, update and restore jobs do not wait for the restore.
- **Durable apt restore limits**: the restore writes back only saved paths under `/etc/apt/` and `/usr/share/keyrings/` plus key files named by a saved source (`signed-by` / `Signed-By:`, including deb822 continuation lines); anything else on the volume is ignored with a log line. It runs `dpkg --configure -a` first when dpkg was left half-configured. The recorder's list lock is stale after 60 s whatever its pid.
- Starts OpenClaw gateway with `--allow-unconfigured`. The token is passed in `OPENCLAW_GATEWAY_TOKEN`, not as `--token`, so it is no longer in process listings (`ps`, `docker top`) on the host or in the container (`/proc/*/cmdline`). Agents on OpenClaw 2026.9.3, and on a 2026.9.9 image built before 384bd8e, still use `--token` until they are recreated or updated. This removes the argv exposure only: processes in the container run as root and can still read the environment and the token file, and the gateway's child processes now inherit the live token in their environment; the token is still in the container environment (set by Rev4a at create, visible to `docker inspect` and every `docker exec`) and in `/root/.agent-token`, both readable by root only inside the container: `openclaw gateway --bind lan --port 3000 --auth token --allow-unconfigured`. `rev4a-gateway-auth` reads `openclaw.json` first: if it sets `gateway.auth.token`, `gateway.auth.password` or a non-token `gateway.auth.mode` (config beats the environment), or cannot be read, the entrypoint keeps `--token "<token>"` and logs why. Rev4a never writes `gateway.auth`.
- The image is multi-arch (amd64 + arm64) from the 384bd8e build on: an agent created or recreated on an Apple Silicon Mac or an ARM server pulls and runs the native build. 2026.9.3 (28cf675) and older tags are amd64 only and run emulated on ARM hosts; on a Mac the native image arrives after the new 2026.9.9 build is downloaded (NEW BUILD) and the agent is recreated or updated; a retag of a pre-multi-arch `:latest` copies only amd64. Agents keep their current image until recreated or updated. Files an agent installed under `/root` (`/root/.local`, global npm packages with native addons) were built for the old architecture; a volume moved to another architecture may need them reinstalled.
- Everything else (controlUi, model refs, providers) is handled by the create route and the Gateway sync module

### Template directories
The bundled `agent-templates/custom/` directory contains `AGENTS.md`, `MEMORY.md`,
and `BOOTSTRAP.md`. Add another template by placing its files in a new subdirectory
of `agent-templates/`. Templates can also include `SOUL.md`, `IDENTITY.md`,
`TOOLS.md`, and `HEARTBEAT.md`. OpenClaw uses `BOOTSTRAP.md` on first run and the
agent deletes it when setup is complete.

At container creation these files are **copied** into `/root/.openclaw/workspace/`
through `docker exec` (not bind-mounted), so agent edits never spill back to the Rev4a
repo. Each file is installed whole, and only when the workspace has no file with that name (see
[Agent persistence](#agent-persistence--lifecycle)).

---

## Gateway Page (`/gateway`)

One job: provider configuration. API keys, which catalogue models this deployment
offers, and pushing that catalogue to every agent.

For DeepSeek models, each model row shows the current peak/off-peak band and its
current rate. An open page refreshes those figures after the next band change.

- Reads the model catalogue from `models.config.json`, merged with user toggles in
  `<data dir>/model-overrides.json`
- Scans providers with keys in `<REV4A_DATA_DIR>/data/provider-keys.json`
- Model toggles, key saves and Sync All wait for an asynchronous fleet sync that
  writes `models.providers.rev4a` into eligible running and stopped containers.
  The dashboard continues to serve requests during the sync
- **Does NOT touch** `agents.defaults.model` or `agents.list[].model` — those are
  per-agent settings

### Per-agent model, elsewhere

Choosing which model one agent runs is not on this page. It lives in the Model
section of that agent's detail panel on the Agents page
(`app/agents/ModelSection.tsx`), which calls `PUT /api/gateway/agent` to write the
model ref into that container's `openclaw.json`. No gateway restart: OpenClaw
watches the file and hot-applies the change.

The model is a property of the agent, not of the gateway. See
[GATEWAY.md](dev/GATEWAY.md) for the write semantics: omitting `fallbacks` keeps the
agent's current list, `[]` clears it.

### Model Catalogue (`models.config.json`)
File-based, tracked in git. Each entry:
```json
{ "id": "deepseek/deepseek-flash", "name": "DeepSeek Flash", "provider": "deepseek", "enabled": true }
```
Models with `enabled: false` are ignored.
Only models whose provider has a key in `<REV4A_DATA_DIR>/data/provider-keys.json` are synced.

---

## Key Gotchas

1. **`auth.mode: "none"` + `0.0.0.0:3000`** → OpenClaw refuses to bind. Must be `auth.mode: "token"`.
2. **Control UI token** comes from `/root/.agent-token` when present. The entrypoint uses the container's `OPENCLAW_GATEWAY_TOKEN` when the file is absent and generates a token if it has no usable value. If `openclaw.json` sets `gateway.auth.token`, the entrypoint explicitly passes the resolved agent token so it takes precedence.
3. **API routes need full build** — after editing `route.ts`, run `npm run build`. Server restart alone is not enough.
4. **Container directory listing** uses `docker exec` with `ls -1Ap` (single line per entry, trailing `/` on directories). Do NOT use `ls -la` with regex parsing.
5. **Subdirectory detection** for containers: `docker exec … test -d "$path" && echo YES || echo NO` before deciding to list or read.
6. **Service worker cache** (`public/sw.js`): if stale versions appear in the browser, delete this file and rebuild. Currently removed.
7. **Browser cache on workspace page:** the API uses `cache: 'no-store'` but the browser may still cache the rendered page. Use hard refresh (Ctrl/Cmd+Shift+R) or incognito mode to verify.

---

## Troubleshooting

### Login loops on plain HTTP

Since 1.28.0 the cookie mode is automatic: login, wizard completion and wizard reset pick the cookie flags from the scheme in the request's `Origin` header (`lib/session-cookie.ts`). An `https:` Origin, or none, gives Secure + Strict; an `http:` Origin gives a non-Secure Lax cookie, so plain HTTP by IP no longer needs a flag. A session made over HTTP and later used over HTTPS is upgraded once per tab by `POST /api/auth/refresh-cookie` (same token, Secure + Strict, never longer than its `exp`). After accepting the password, login checks `/api/auth/check` before navigating. A `401` keeps the page open: on HTTP it asks you to allow cookies for the site or serve Rev4a over HTTPS. On HTTPS the message asks you to allow cookies for the site. Wizard completion uses the same check before opening the dashboard; it writes the persistent completion marker and the legacy `wizard_done` cookie, not a login session. A failed completion stays in the wizard with a retry message. A network error or another error status from the session check shows a verification/retry message instead of blaming cookie settings.

**INST-4 update note:** this is a client-only check after login or wizard completion. Existing sessions, cookie flags, defaults, databases, configuration, provider keys and agent volumes are unchanged. There is no migration or startup scan; older agents and rollback remain compatible. Installs already affected receive recovery instructions on their next login; Rev4a does not change their transport settings automatically.

### "Could not start the backup" and the message names the data folder
Backups are written by a helper container that bind-mounts `<data>/backups` (`~/.config/rev4a/backups` by default). If Docker cannot mount that folder the backup fails and the message names the path. Typical causes: Docker installed as a snap (it cannot see hidden folders in $HOME), Docker Desktop without that path in its shared folders, SELinux (label denial on the bind mount) and Docker user-namespace remapping (the helper cannot write the folder). Fix: share the path with Docker, or set `REV4A_DATA_DIR` to a folder Docker can mount (move the existing `backups/` folder with it), then retry. A mount that works but cannot be written (SELinux, user-namespace remapping) fails the same way before anything is archived, with "the backups folder <path> is not writable from the container"; Rev4a does not add the `:z` label on its own.

### Backups, updates or recreates fail with "the backups folder … is not writable from the container"
Docker with user-namespace remapping, or SELinux, may be unable to write `<data>/backups`, so every backup, update and recreate (they all start with a backup) fails with that write-check error before anything is archived. Fix: give the user Docker maps its root to write access to the folder, or move the data folder with `REV4A_DATA_DIR` to one Docker can write. Rev4a does not add the SELinux `:z` relabel on its own: relabel the folder yourself (`chcon -Rt svirt_sandbox_file_t <data>/backups`, or mount it with `:z` in your own setup).

### Old backups still in the Docker volume after an update
The migration of backups from the `rev4a-backups` volume to `<data>/backups` moves one verified file at a time. A file whose copy does not read back stays in the volume, is named on the System page and in the logs, and the migration goes on with the next file (the volume is then kept, with those files in it). If it stopped because Docker did not answer (Docker Desktop started after Rev4a), it tries again every 5 minutes on its own; other stop reasons resume at the next start.

### Host backup and restore

`scripts/backup.sh` includes the contents of a top-level symlink to an existing directory under that
symlink's name. Nested symlinks, symlinks to files, dangling symlinks and hard-link entries cause it to
list the offending entries, remove the archive and exit 1. If tar reports changed or unreadable files
and the archive can still be listed and has no links, the script keeps it with an incomplete-backup
warning and exits 1.

`scripts/restore.sh` refuses incoming archives with links and checks the current tree for symlinks
before stopping the service. This keeps linked directories in place. Restore into a fresh real
directory by setting `REV4A_DATA_DIR`. To re-create a directory link afterwards, put the restored
files on its target filesystem first. The safety backup checks the archive for links, including
hard-link entries. Any failure leaves the current data in place and tells you to restart
`rev4a.service` if the script stopped it. Both scripts exclude the top-level `backups/` entry.

`restore.sh` never deletes `<data>/backups`: it sets the folder aside before the swap and puts it back file by file (a `backups` that is a symbolic link is left where it is and recreated after the swap), and if anything fails it prints where the kept folder is (`.rev4a-keep-backups.<pid>` next to the data folder). A file of the same name inside the restored archive does not replace a current one (it is kept as `*.from-restore-archive`).

### Workspace shows old files
1. Hard refresh (Ctrl/Cmd+Shift+R)
2. Open incognito/private tab
3. Check API directly: `curl -H "authorization: Bearer <token>" 'http://127.0.0.1:3740/api/workspace?action=list'`

### API returns 500
- `docker exec` may fail on certain directories; the error text says why. 502 means the agent is stopped, 503 that Docker is down

### "Empty workspace"
- Verify the API returns files (test with curl)
- Ensure the `workspace` parameter is a valid workspace ID

### Old version persists after rebuild
1. Restart the dashboard with `sudo systemctl restart rev4a.service` under systemd or
   `rev4a restart` under a standalone `rev4a serve` supervisor.
2. If startup reports a port conflict, choose another port with `PORT` or `--port`.
3. Check whether `public/sw.js` exists and remove it if present.

---

## API Test Commands

```bash
# Login (get cookie)
curl -c /tmp/cookies.txt -X POST http://localhost:3740/api/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"password":"***"}'

# List workspaces
curl -b /tmp/cookies.txt 'http://localhost:3740/api/workspace?action=list'

# List Atlas container files
curl -b /tmp/cookies.txt 'http://localhost:3740/api/workspace?workspace=container-openclaw-atlas'

# Read a file
curl -b /tmp/cookies.txt 'http://localhost:3740/api/workspace?workspace=container-openclaw-atlas&path=/root/.openclaw/workspace/SOUL.md'

# Write a file
curl -b /tmp/cookies.txt -X PUT http://localhost:3740/api/workspace \
  -H 'Content-Type: application/json' \
  -d '{"workspace":"container-openclaw-atlas","path":"/root/.openclaw/workspace/test.md","content":"hello"}'
```

---

## Repository Structure

```
/path/to/rev4a/
├── app/                     # Next.js app router pages & API routes
│   ├── agents/
│   ├── api/                 # API routes (workspace, agents, vault, auth, …)
│   ├── components/          # Reusable React components
│   ├── containers/
│   ├── dashboard/
│   ├── login/
│   ├── memory/
│   ├── plugins-skills/
│   ├── skills/
│   ├── tools/
│   ├── vault/
│   └── workspace/
├── docs/                    # Project documentation
│   ├── REV4A.md           # This file — operational docs
│   └── ARCHITECTURE.md      # Design & future vision
├── lib/                     # Shared utilities (apiFetch, vault, memory-context)
├── public/                  # Static assets
├── scripts/                 # Utility scripts (setup, helpers)
├── .env                     # Local env vars (gitignored)
├── proxy.ts                    # Auth gate — redirects to /login without a valid JWT cookie
├── next.config.mjs
└── package.json
```

### OpenClaw migration safeguards
Clicking Update immediately after Start now waits for the existing Gateway before reading
the baseline. The row stays `pending` for up to 5 minutes and shows
"Waiting for the agent to finish starting…". A timeout or a stopped container fails with
instructions to wait until the agent is ready and try again, before any backup or stop.
An unreadable cron list is retried once after 5 seconds. Button availability, existing
rows, stored statuses and data formats are unchanged; no repair of agent data is needed
for earlier attempts that failed before the backup.

Create and Update check the actual target version and Docker headroom before changing an agent.
For OpenClaw 2026.10.10 and 2026.12.3, a selected finite cap below 4 GB is refused (12.3: about 1.2 GB idle, 2.3 GB peak while migrating a large agent). Basic checks passed at 3 GB, but repeated CLI configuration/model checks
exhausted that cap; the remaining case passed at 4 GB. Larger workloads may need more. No limit remains unlimited, and the
Configuration default is unchanged. Stop other agents or increase Docker memory when admission
reports insufficient capacity; Rev4a never changes caps automatically.

Update distinguishes the evaluated upstream-owned retired cron from lost user jobs. Old cron-only
failures can be audited from their exact pre-update archive without overwriting the original failure.
After a successful 9.x to 2026.10.10 Update, Rev4a associates affected ChatGPT/Codex cron jobs
with the account only when exactly one OAuth profile is connected. This migration policy is
explicit: zero or multiple profiles leave jobs unchanged and retain the selection guidance.
Default jobs keep model/fallback inheritance; explicit models and existing account associations
are preserved. The original model is journaled in Rev4a before native selection. Lost responses
leave unfinished intent that later passes and startup/60-second background retries reconcile with
revision guards, including journaled pins on CLI routes that did not create an inference binding.
The journal is per agent, update ID and job ID, so rollback followed by re-upgrade adopts again.
Starting an Update atomically supersedes earlier unfinished journals. Adoption uses the Update's
lifecycle claim; background repair takes that agent's claim and only repairs the latest update's
journal, skipping busy agents until a later retry. A job is complete only after its original model
is restored. The Agents update result counts association only after verifying the persisted binding
to the intended account. Only routes known before mutation to use CLI execution may report
**no binding needed (model left/restored)** without a binding; failed or unverified selections
remain pending for retry and are not reported as repaired.

For the evaluated 9.3/9.9 to 10.10 upgrade, the confirmation explains legacy automation account
adoption. Subscriptions lists read-only account references for every connected ChatGPT OAuth
profile. A Crons run with the exact missing-account refusal links to its native automation settings
and explains the explicit selection, optional return to Default, and verification before resuming.
See [Automation account adoption](dev/GATEWAY.md#automation-account-adoption-on-openclaw-20261010).

OpenClaw 2026.12.3 needs no adoption step. Evaluated on 2026-12-06 (amd64): a 9.3 agent signed in
with ChatGPT, with one automation on the agent's default model and one with an explicit model, was
updated straight to 12.3 twice (with a rollback between). Both automations ran on the account
afterwards, so adoption and its notice stay limited to the 10.10 target. On 12.3 the update also
reports `heartbeat-main` as converted (OpenClaw moved heartbeat to Automations in 2026.11.5; the job
keeps its id and stays disabled) and the upstream `skill-collection-review` job as retired.

Restore first checks a pinned copy of the archive, saves a cold recovery copy, and only reports
completion after the restored Gateway is ready: within 10 minutes, or 40 when the archive comes from an older
OpenClaw and its first boot migrates the data (OC-11: about 10 minutes for a 1.8 GB agent on 2026.12.3). Recovery archives referenced by retained restore
history survive automatic pruning. Partial/interrupted jobs require review and retain recovery
information; they are never automatically extracted over newer work. The BACKUP panel shows the
phase, retained failure and recovery filename. Older completed restores without Gateway evidence
carry an explicit notice. Versioned archives are checked against the target's core schema ceilings.
Unknown targets, unrecognized metadata-free schemas, corrupt/newer formats and source archives still
in the legacy Docker volume refuse safely. Check temporary disk requirements in the API reference
before a large restore.

Extraction uses a persisted, uniquely named and labelled helper. On failure or timeout Rev4a
removes it and independently confirms absence before freeing the volume or deleting its pinned
source. The BACKUP panel shows `unresolved` cleanup and keeps lifecycle actions locked if Docker
cannot confirm removal or the direct restore could not confirm an agent stop. Failure messages
report stopped, still running or unknown agent state accurately.

On Rev4a startup, an active restore becomes interrupted for review. An extraction interrupted by
the restart becomes `unresolved`, names its helper and keeps its reservation and pinned source.
Startup makes no Docker cleanup calls; there is no periodic restore recovery scan, and historical
restore rows are untouched.

In Agents > Backups, **Resolve restore** opens a confirmation for an unresolved restore. On confirm,
Rev4a stops and removes only containers with that restore's agent and row-ID labels, independently
confirms absence, then releases the reservation and records the outcome. The button shows
**Resolving…** and disables sibling actions during the request. A cold-backup helper has no restore
label and is never selected; the agent container is never stopped or removed by resolution. If no
labelled helper remains, resolution still releases the reservation. If Docker is unavailable or
cleanup is unconfirmed, the state stays unresolved: restore Docker access and retry the button.
Resolution does not establish data integrity: review the current volume before starting the agent
or restoring its recovery backup. Do not downgrade Rev4a while cleanup is unresolved: older panels
do not understand this status.

A cron-retirement audit deferred because the Gateway was unavailable at startup is retried on
later Agents panel reads, at most once every five minutes, using the same archived evidence and
concurrency guards. The original failure diagnosis remains available.

OC-10 behavior changes: restore cleanup after a server restart is an explicit operator
action, restricted to restore-labelled helpers. There is no historical-volume cleanup scan.
Cron adoption journals are scoped to each update and repair pins even without an inference binding.
Only the latest update owns repair intent; a new Update supersedes older unfinished journals.
Repair and lifecycle operations are serialized, and no-binding routes are reported separately from
verified association. Default, empty and explicit model choices remain intact.
Repair skips agents owned by cold backups or other operations. A stale repair reservation is
cleared at startup without starting an intentionally stopped agent or disturbing a cold backup.
No-binding success requires a CLI route known before mutation; rejected or unverified selections
remain failed and retry later.
Existing configuration, credentials, agent volumes and defaults are not rewritten. New DB storage
is additive and idempotent; evaluation-build journals are copied once into legacy update scope 0
without deleting their originals. A transactional migration marker prevents writes on later opens,
including after a partial copy. Unowned legacy scope 0 is retained for audit/manual review rather
than background mutation. The first startup only marks active restores, with no Docker scan or
archive extraction; older agents retain their normal lifecycle controls. Previous releases can
read the original data and ignore the additive fields/tables, but cannot finish pending repairs or
honor unresolved reservations: finish cleanup/model repair before downgrading.

## BUG-23 update note: Claude account terms

Connected Claude accounts blocked by updated Anthropic terms now show guidance in the connect
dialog, Subscriptions usage block and agent MODEL line. Open claude.ai, sign in with that account
and accept there; Check again refreshes the account. After Open, the dialog and usage block also
check every 15 seconds while visible, for at most 5 minutes. Rev4a never accepts terms or drives
the notice, because Anthropic's Consumer Terms §3.7 forbid automated access and Claude Code
requires Anthropic's own account flow. A successful connection stays configured.

No database, configuration, environment, provider vault or agent volume changes are introduced.
For already connected accounts, the first usage read after the dashboard starts is a Haiku
probe, so a pending notice is found as before.
There is no startup scan or first-run workload; Connect adds only the bounded existing usage
probe (60-second in-container timeout). Older Claude Code notices with different text simply
keep the previous generic usage error and non-fatal connection behaviour. All response fields
are additive; the previous Rev4a release can still use the same stored data on rollback.
