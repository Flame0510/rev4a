# What PULSE Can Answer

> **Last updated:** 2026-12-11

PULSE is the in-dashboard AI concierge for Rev4a. This document defines what she can and cannot answer.

PULSE needs a provider API key and an enabled model in Gateway. If the model
list is empty, use **Open Gateway** in the chat panel. Agents can use connected
ChatGPT or Claude subscriptions without a Gateway key.

---

## Navigation Questions

- "Where do I find the agents page?"
- "How do I find or pin an agent?" — On **Agents**, search by name, ID, primary model or the model label on the card, or use the **Name** and **Status** sort options. Click the pin button on the agent's row (between its name and Open) to move it to the top group across devices; pinned agents keep the order they were pinned in.
- "Which agents need action?" — Use **Needs attention** on the Agents page to find model issues, running agents with a **NOT READY** Gateway chip, browsers waiting for approval, agents on an OpenClaw version that is no longer supported, unapplied port changes, and dead or restarting agents.
- "How do I get to the container list?"
- "Where do I see CPU, RAM or disk usage of the server?" — The System page (`/system`), and the Machine card on the Dashboard, which also shows a small line of CPU and RAM over the last hour (the full charts are on System).
- "Which agent is using the most CPU or memory?" — The "Agents and containers" section of the System page: one row per container, sorted by CPU, with memory, storage and processes; open a row for its charts. An agent's own panel has the same numbers under RESOURCES.
- "Can I cap how many CPU cores an agent uses?" — Yes. Set **CPU limit** when creating the agent or edit it under **Resources** on the agent's panel. Fractional limits such as 0.5 are supported. Ordinary changes apply live. To clear a cap, leave the field blank and choose **Apply and rebuild**. The cap survives rebuilds and restore, and a default in Configuration only prefills the create wizard.
- "Can I limit how much memory an agent uses?" — Yes, optionally. Under **Resources → Resources** in the agent's panel, the *Memory limit* row has an Edit button (applied at once, no restart; removing a limit restarts a running agent). The default is no limit: a limit kills a process that goes over it, it does not slow it down. The Configuration page has a default that only prefills new agents.
- "Did the packages I installed with apt come back after an update?" — The agent panel's SYSTEM PACKAGES section shows the recorded packages and the last restore (state, time, reinstalled, failed with the error). A restore that fails or is partial also raises a `packages_failed` alert in Recent alerts on the System page. An agent on an older image says its image does not record packages: update the agent.
- "Why was something killed in my agent for lack of memory?" — Either the agent reached its own memory limit, or (with no limit set) the host ran out of memory. RESOURCES shows "Out of memory …" for 24 hours and Recent alerts on the System page lists it as `container_oom` (at most one alert per agent every 10 minutes, with the number of kills). With a limit: raise it. Without one: the machine is short of memory; set limits on the other agents or free memory.
- "What is filling the disk?" — The "Docker storage" block on the System page lists images, volumes (including names of unused volumes), writable layers and build cache. It shows when Docker measured them and warns when the reading is more than two hours old.
- "Why is there a red bar or an alert on the System page?" — "Recent alerts" at the bottom of the System page lists what crossed its limit and when.
- "Why did I get a spend or loop alarm?" — The daemon checks the proxy's metering after each costs pass. `spend.session`: a session reached its model's whole context window (a healthy one compacts first; compactions failing is the usual cause). `spend.loop`: in the last hour most calls failed with millions of prompt tokens. `spend.unusual`: the last 24 hours cost over 3 times the agent's usual day and over $2. `spend.unaccounted`: a provider balance fell more than Rev4a's agents explain, so the key may be used elsewhere. They are alarms only, nothing is blocked. Snooze 24 h on the alert, or in the agent panel under Resources → Costs, silences an agent for a day.
- "Where can I see the first-run wizard?"
- "Is there a page for cron jobs?"
- "Where can I see my AI providers?" — The Gateway page (`/gateway`) shows providers and the model catalogue. Which model an agent runs is on the Agents page, in that agent's detail panel.
- "How do I create a new agent?" — Open **Agents → New** and choose a template and an agent name. You can deploy with an empty model catalogue.
- "What templates are available?"
- "What is the Custom template?"
- "How does the custom agent bootstrap work?"
- "Where is the lineage graph?" — The Dashboard has a compact Lineage widget. Choose **Open in Lineage** to open the full graph with the current filters.
- "Where do I find older events or just errors?" — Use **Event history** on the Dashboard. Choose **Errors** to narrow the list and **Load more** to go back through retained events. Select an agent in the Lineage widget to narrow the history to that agent.
- "How do I open the file explorer?"
- "Which page shows costs?" — The Costs page (`/costs`): what each agent spent, by day, agent, model and session.
- "Where do I manage credentials (GitHub, Trello, etc.)?"
- "Where do I connect a ChatGPT account to an agent?" — The Subscriptions page (`/subscriptions`), in the "ChatGPT (Codex)" accordion.
- "Where do I connect a Claude Pro or Max plan to an agent?" — The Subscriptions page (`/subscriptions`), in the "Claude (via Claude Code)" accordion, marked Experimental.
- "How do I connect an agent to Telegram?"
- "How do I approve a Telegram pairing?"
- "What does the TG badge mean?"
- "How do I get to the gateway?"
- "Where is the terminal for a container?"
- "Where can I edit memory files?"
- "How do I see the plugins?"
- "Where can I check system health?"

## How-To Questions

- "How do I create an agent?" — In **Agents → New**, choose a template and name the agent. If the Gateway offers models, pick one or turn on **No model — I will use a subscription**. If you deploy without a model, use **Set up the model** to connect ChatGPT or Claude (Experimental), or add an API key in the Gateway. From Gateway, use **Back to the agent's model** to select a model.
- "Why does my agent say No model?" — Its primary model is unset. Use **Connect subscription** on its card or in its detail panel. The card and panel replace their Control UI buttons until a primary is set. Existing channels remain visible and removable in Channel Manager, and adding one requires a model.
- "How do I set up Rev4a for the first time?"
- "How do I complete the first-run wizard?"
- "How do I add an API key for a provider?"
- "How do I filter agents by status?"
- "How do I open a terminal for a container?"
- "How do I configure a provider?"
- "How do I set up the gateway?"
- "How do I enable/disable models on the gateway?"
- "How do I check if my API key is working?"
- "How do I take a screenshot of the dashboard?"
- "How do I view memory files?"
- "How do I switch a credential on for an agent?"
- "How do I back up an agent?"
- "How do I restore an agent from a backup?"
- "How do I rebuild (recreate) an agent's container?"
- "How do I delete an agent?"
- "How do I restart the Rev4a server?"
- "How do I change environment variables?"
- "How do I see the session lineage?"
- "How do I log in to an agent's control UI?"
- "Where can I see if my dev server is listening and find its public URL?" — In 1.30.0, open the agent panel's Ports section and press Refresh for a new sample.
- "How do I set up Domain mode or check its DNS?" — Open **Remote access → Domain mode** for the required records, **Check**, the server setup commands and Caddy status. Setup and its dry run refuse when the local Caddy admin API does not answer. If the dashboard listens locally in Domain mode and Caddy's admin API is unreachable at startup, the dashboard log gives recovery instructions and the path to the data directory's `.env`.
- "Can I install each agent as its own app?" — In Domain mode, open the agent's HTTPS Control UI and use your browser's install action. On iOS, **Add to Home Screen** may suggest **OpenClaw Control**. Edit that name before adding it.
- "Where is the password for agent dev ports?" — In Domain mode, open **Remote access → Domain mode** and select **Show** under **Dev-port credential**. The username is `rev4a`.
- "Can I share one dev port without a password?" — In Caddy Domain mode, open the agent panel's **Ports** section, turn off **Requires sign-in** for that port and confirm. Turn it back on to require Basic auth again. When sign-in is enabled for a running port, **Retry sign-in** appears if the live route is public or its authentication is unknown. A dev port published on a non-loopback address warns that it is open without a password, including in Domain mode.
- "Why does the Control UI ask me to approve this browser?"
- "How do I approve or revoke a browser for an agent?"
- "How do I give someone else access to an agent's Control UI?"
- "How do I update an agent to a newer OpenClaw version, and how do I go back?"
- "How do I register a new provider via OAuth?" — Gateway provider OAuth is not supported; the unused endpoint was removed. Add providers by pasting an API key on the Gateway page (`/gateway`). To connect a ChatGPT Plus or Pro account to an agent, use the separate Subscriptions page (`/subscriptions`); that device-code login stays inside the agent. The same page connects a Claude Pro/Max plan through Claude Code (Experimental), with a guided sign-in.
- "How much of my ChatGPT quota is left?" — Open the Subscriptions page (`/subscriptions`): at the top of "ChatGPT (Codex)" each connected account shows its 5-hour and weekly usage with the reset times (Refresh waits for a new reading; a reading is fresh for 3 minutes, and one up to 30 minutes old can be shown with its age and "refreshing" while it updates). The agent panel's MODEL section shows the same as "5h 86% left · week 98% left". The quota is the account's, shared by all agents signed in with it and your own Codex use.
- "Will my ChatGPT or Claude quota run out before reset?" The Dashboard's **Subscriptions** section and the Subscriptions page show each window's pace. **Runs out** gives the estimated time and how far it is before the reset. **Reserve** means you are using less quota than expected for this point in the window. A warning pill appears from 80% used up to the limit, where the window says **Limit reached**.
- "What is using my Claude plan?" — On the Subscriptions page (`/subscriptions`), open **What is using your plan** below the Claude account's usage limits when it is available. The estimates come from Claude Code sessions on the source agent's machine and the shares overlap. The page also shows per-model weekly limits when Claude Code reports them.
- "How do I manage agent model fallbacks?"
- "How do I use my ChatGPT subscription in an agent?" — Open the Subscriptions page (`/subscriptions`), open "ChatGPT (Codex)", press Connect on the agent, open the link, enter the code with your ChatGPT account, then Rev4a automatically sets a subscription model if the agent has no primary or fallbacks. To pick a primary or fallback manually, use the agent panel's MODEL section (subscription models appear next to the Rev4a proxy models). If no fallback is set, the previous model is pre-filled as the first fallback and is used when the subscription reaches its usage limit. Disconnect on the Subscriptions page signs the account out. The agent goes back to a configured fallback of another provider or its Rev4a model. When that subscription supplies the primary model and there is neither, the model is cleared; a primary from another source is kept and the agent shows "No model" until you set one.
- "How do I use my Claude Pro or Max plan in an agent?" — Open the Subscriptions page (`/subscriptions`), open "Claude (via Claude Code)" (Experimental), press Connect on the agent, sign in on claude.com in the tab the dialog opens (or press Copy link to open it in another browser or device; if the clipboard is refused the link is shown to copy by hand), paste the code Anthropic shows and press Continue. Rev4a installs Claude Code in the agent the first time, then switches the agent's `anthropic/*` models to Claude Code. Rev4a automatically sets a model if the agent has no primary or fallbacks and the account can use Claude. To choose a model manually, use the agent's MODEL section ("Claude subscription" group). Usage counts against your own Claude plan; for round-the-clock automation an API key is the safer choice. Disconnect signs out and leaves Claude Code installed. The agent goes back to a configured fallback of another provider or its Rev4a model. When that subscription supplies the primary model and there is neither, the model is cleared; a primary from another source is kept and the agent shows "No model" until you set one. Rev4a also sets `IS_SANDBOX=1` in the agent's Claude Code settings so that manual compaction (Compact) works on Claude sessions, including agents connected earlier. The sign-in stays inside the agent and Rev4a stores neither the code nor a token.

- "How do I change when Claude Code compacts a chat?" — In the connected agent’s MODEL section, find **Context limit** on the Claude line, choose a size and press **Save**. The default is 300k tokens. Choose **1M (no limit)** to lift an earlier cap on managed models with a native 1M window. Running chats pick up the setting when they restart. The control needs OpenClaw 2026.10.10 or later with a Rev4a adapter and a configuration Rev4a can safely merge.
- "How do I connect an agent to Telegram?" — Set a primary model, then use **Manage Channels** in the agent panel and add a Telegram bot token.
- "How do I approve a pairing code?"

## Explanation Questions

- "What does the lineage graph show?"
- "What do the different statuses mean (working, idle, done, error, aborted)?"
- "What is a gateway?"
- "What is the Provider Gateway?"
- "What is the difference between a plugin and a skill?"
- "What are MCP tools?"
- "What is the vault?"
- "What are credentials in Rev4a?"
- "What is an agent template?"
- "What happens when I recreate an agent?"
- "How do agent backups work, and what should I do if Cancel cannot confirm cleanup?"
- "What is an agent persistent volume?"
- "What is the first-run wizard?"
- "What is the Provider Gateway proxy?"
- "How does the SSE stream work?"
- "What is the shared gateway token?"
- "What are model fallbacks?"
- "What is the Channel Manager?"
- "What is pairing?"
- "What is Telegram pairing?"
- "What is the TG badge on the agent list?"

## Troubleshooting Questions

- "Why is my agent not showing up?"
- "How much did my ChatGPT subscription save?" — Open the Costs page (`/costs`) and read the "ChatGPT subscription" section for the range you pick (Today, 7 or 30 days): its API value is what the calls made with the subscription would have cost at OpenAI API prices (OpenClaw's price catalog, refreshed every 6 hours). Those calls are covered by the plan, so they are not in Spent. A model without a price shows "no price" and the value is then "at least". The plan's usage limits are on the Subscriptions page (`/subscriptions`). Calls an agent runs on a Claude plan through Claude Code are shown the same way in a separate "Claude subscription" section (at Anthropic API prices).
- "Why are costs missing for some sessions?" — On the Costs page, calls to a model without a price are listed under "Calls without a price": the model left the catalogue or has no price yet.
- "Why is the Costs total higher than Home's Spent today? / What are Unidentified callers?" — Home and the agent panel show each agent's own figures. The Costs page counts, per agent, the larger of that and what the Rev4a proxy metered (it sees every call, including ones an agent never recorded, such as a failed context compaction). "Unidentified callers" are calls that reached the proxy without an agent header (an agent not yet synced, or another client); they are listed but not counted in Spent. "Rev4a assistant" is PULSE's own spend and is counted.
- "Why can't I connect to the container terminal?"
- "Why is the gateway sync not working?"
- "How do I check if the daemon is running?"
- "Why are credentials not showing in my agent?"
- "What does the yellow diamond next to an agent mean?"
- "Why is the agent base image banner showing?"
- "How do I fix 'image is outdated'?"
- "How do agent image updates work?" — The banner on the Agents page runs a `docker pull` and shows the percent of layers finished and docker's latest output line, with a Cancel button once the download is running; there is no modal or live log. The banner also offers a **newer build** of a version you already have ("A newer build of the agent image X is available"); agents keep their current image until recreated (a new build of the same version reaches an agent only by a recreate; an update to a newer OpenClaw version moves it too). The outcome is reported even if it happened while you were away, as long as it is less than 30 seconds old.
- "How big is model X / how many parameters does it have?" — Open the **Details** modal from the model row on the Gateway page: parameter counts, architecture and benchmark numbers come from the model's card on Hugging Face, with the vendor's own claim where it makes one. Models whose weights are not published (OpenAI, Anthropic, Google, Qwen's Plus/Max line) show no parameter count: the size is not public and Rev4a does not estimate it.
- "Can I run Rev4a on a Mac?" — Yes, for personal or local use, with Docker Desktop running. Install Node.js 22 with Homebrew or nvm, then run `npm i -g rev4a` and `rev4a serve` as your own user, without sudo (as root on macOS the data goes to root's home and Docker Desktop is usually unreachable; Rev4a prints a warning). There is no service: keep the terminal open, and the agents pause while the Mac sleeps. On a laptop set `REV4A_LISTEN=local` and `REV4A_AGENT_PORTS_LISTEN=local`. Caddy Domain mode needs Linux. For an always-on fleet, use a Linux VPS. Guide: CONNECT.md → Run on macOS.
- "How do I update Rev4a itself?" — The "Update available" banner starts `rev4a update` in the background (the same command as from a shell). It installs the new version and Rev4a restarts itself, so the dashboard drops for a short while; every open tab shows a full-screen "Updating Rev4a" screen with the current phase (installing, restarting; on an npm install the build runs inside "installing", and "building" shows for a git checkout or a fallback build) and reloads when the new version answers; if the update fails the screen shows the error and the log with Retry, Reload and Dismiss. While it runs, changes made in the dashboard are refused with "Rev4a is updating". The update's output is written to `update.log` in the Rev4a data directory (`~/.config/rev4a/data/update.log`) — with the terminal of an update started from a shell, the place that says why an update failed.
- "Why does Rev4a say the release is still being published on npm?" — npm has announced the version but its package is still unavailable. On npm installs, Rev4a keeps checking for the package for about six minutes (13 checks, 30 seconds apart). If it is still missing at the end, the update stops before install, build or restart. Try again in a few minutes.
- "Why is my Telegram bot not connecting?"
- "Why can't I approve a pairing code?"
- "Why is the TG badge missing from my agent?"

## What PULSE CANNOT do

- Access real-time data (session costs, live statuses, actual CPU/RAM). She only knows features and navigation.
- Execute actions (create agents, sync gateway, change config). She guides you to the right page.
- Read the contents of specific files on the server.
- See your API keys or credentials.
- Predict costs for future sessions.

---

## How PULSE uses context

When you ask a question, PULSE knows which page you're currently on (e.g. `/agents`, `/gateway`). She tailors her answer to the page you're looking at. If you're on the Agents page and ask "how do I create one?", she knows you mean an agent, not a cron job.

### Best results
1. **Open the relevant page first.** PULSE gives better guidance when you're on the Agents page asking about agents, or on the Gateway page asking about model routing.
2. **Be specific.** "How do I add a fallback model?" works better than "help me with models."
3. **Ask follow-ups.** PULSE remembers the conversation within the same chat session.

## OpenClaw migration safety
- "Why does Create or Update refuse my memory limit?" — OpenClaw 2026.10.10 and 2026.12.3 require at least
  a 4 GB finite cap for these operations. On 10.10, 2 GB failed compatibility checks and repeated CLI
  configuration/model checks exhausted 3 GB; 12.3 idles at about 1.2 GB and peaked at 2.3 GB migrating a large agent. This is bounded guidance, not a universal minimum. No limit stays unlimited; host capacity is checked separately.
  Existing caps/defaults are never raised or removed automatically.
- "Why did a completed old restore get a warning?" — Older restore jobs did not record actual Gateway
  readiness. The warning asks you to check the current agent; it does not prove historical data loss.
- "How can I recover a failed restore?" — Read the BACKUP panel's error and recovery filename. New
  restores save current state before replacing data and require a ready Gateway before completion.
  An interrupted/partial restore is left for review; it never automatically extracts over newer work.
  Unresolved helper cleanup keeps the volume reserved and the source pinned. Use Agents > Backups >
  **Resolve restore**, then confirm: only helpers labelled for that agent and restore are removed.
  The agent container and cold-backup helpers are excluded. No labelled helper remaining also
  permits resolution, even if the agent container is absent. Docker failures retain the reservation
  for an explicit retry. Startup marks active restores for review but performs no cleanup; there
  is no periodic restore scan, and historical rows remain unchanged. Resolution does not establish
  data integrity or restart the agent. Direct restore failures report stopped, still running or
  unknown agent state.
- "Can a cron use my primary model and fallbacks?" — Model selection and inference-account ownership
  are separate. A configured chain does not authorize a different account. For a successful 9.x -> 10.10 Update, the migration policy associates affected jobs only with
  exactly one connected ChatGPT/Codex account, retaining Default inheritance or explicit models.
  Zero/multiple accounts require explicit selection. The Agents result reports verified association,
  failures and **no binding needed (model left/restored)** for routes where OpenClaw creates no
  inference binding; restoring the model alone never counts as account association.
  The original model is saved before selection, so a lost response can be repaired on a later pass
  or after restart without overwriting an operator's intervening model/account change.
  Starting a newer Update supersedes unfinished earlier journals. Only the latest update's journal
  can be repaired, under the agent's lifecycle claim; repair skips busy agents and retries later.
